'use strict';
// The session view's disclosure state and the
// desktop wiring. Companion to tests/disclosure-state.test.js (the
// module contract + the phone disclosure regression).
//
// For EVERY disclosure kind: render a fixture through the REAL renderer, toggle it open the way the
// user would (the host's own inline/handler toggle runs first, then the delegated `bind` reads the
// final state), re-render the SAME records into a FRESH root, call `apply`, and assert the
// host is open again.
//
// The DOM stub is the same minimal one tests/disclosure-state.test.js uses (sibling navigation +
// innerHTML parsing) plus `dispatchEvent` with a capture phase, which the `<details>` 'toggle'
// listener and the delegated click listener need. Reaching into the renderer's internals is done
// through `MR` only — the parts factories are not loadable standalone.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'public', 'index.html');
const INDEX_SOURCE = fs.readFileSync(INDEX_PATH, 'utf8');

const DisclosureState = require('../public/js/core/disclosure-state.js');

// ── minimal DOM ───────────────────────────────────────────────────────────────────────────────────
const _VOID_TAGS = new Set(['br', 'img', 'input', 'hr', 'meta', 'link', 'source']);
const _camel = (name) => name.replace(/-([a-z])/g, (_m, c) => c.toUpperCase());

function _decodeEntities(value) {
  return String(value == null ? '' : value)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function _readAttr(node, name) {
  return name.indexOf('data-') === 0
    ? (node.dataset || {})[_camel(name.slice(5))]
    : (node.getAttribute ? node.getAttribute(name) : null);
}

// A compound selector matcher: an optional leading tag name (`a`, `div`, …) plus any number of
// `.class` / `[attr]` / `[attr="v"]` / `[attr^="v"]` tokens, ANDed together. Every token that is
// actually recognised is required; a token the matcher does not understand (a `#id`, a descendant
// combinator's left-hand part) is ignored rather than silently satisfied — so
// `'#review-messages .thought-group'` matches on `.thought-group`, which is what the review pane's
// document handler keys on. A bare tag selector REALLY checks the tag (before this, an all-tag
// selector like `'a,button,input,textarea,select'` matched every element and every guarded
// `if (target.closest('a,button,…')) return;` bailed out unconditionally).
function _oneMatcher(selector) {
  const source = String(selector).trim();
  const tagMatch = /^([a-zA-Z][\w-]*)/.exec(source);
  const tag = tagMatch ? tagMatch[1].toLowerCase() : null;
  const predicates = [];
  if (tag && tag !== '*') predicates.push((node) => String(node.tagName || '').toLowerCase() === tag);
  const rest = tag ? source.slice(tag.length) : source;
  const token = /\.([\w-]+)|\[([\w:-]+)(?:\s*(\^?=)\s*"([^"]*)")?\]/g;
  let match;
  while ((match = token.exec(rest))) {
    if (match[1]) { const cls = match[1]; predicates.push((node) => node.classList.contains(cls)); continue; }
    const attr = match[2]; const operator = match[3]; const wanted = match[4];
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
    nodeType: 1, tagName: String(tag).toUpperCase(), className: '', id: '', type: '', open: false,
    children: [], parentNode: null, ownerDocument: null, dataset: {}, _attrs: {}, _text: '', _listeners: {}, style: {},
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
  // N2: `hasAttribute` is what the page handler tests to tell a row whose inline handler is still live
  // (hydrated via `innerHTML`) from one a sanitizer stripped.
  el.hasAttribute = (name) => Object.prototype.hasOwnProperty.call(el._attrs, name);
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
  el.contains = (node) => { for (let n = node; n; n = n.parentNode) if (n === el) return true; return false; };
  el.addEventListener = (type, listener, opts) => {
    const key = (opts === true || (opts && opts.capture)) ? type + ':capture' : type;
    (el._listeners[key] || (el._listeners[key] = [])).push(listener);
  };
  el.removeEventListener = () => {};
  // A real bubbling dispatch with a capture phase, so the delegated click listener and the
  // capture-phase `toggle` listener can both be exercised. `event.target` defaults to the element
  // the event was fired on — the delegated listeners read it.
  //
  // N1: a real click bubbles target → … → document → window, so after the node chain the listeners of
  // the tree's `ownerDocument.defaultView` run (the store's final-state read lives there). The window
  // stand-in has no `parentNode`/`ownerDocument`, so this cannot recurse.
  el.dispatchEvent = (event) => {
    const evt = event || {};
    if (!evt.type) return true;
    if (!evt.target) evt.target = el;
    if (!evt.currentTarget) evt.currentTarget = el;
    const chain = [];
    for (let n = el; n; n = n.parentNode) chain.push(n);
    const descend = chain.slice().reverse();
    for (const node of descend) { evt.currentTarget = node; for (const listener of (node._listeners[evt.type + ':capture'] || []).slice()) listener.call(node, evt); }
    for (const node of chain) { evt.currentTarget = node; for (const listener of (node._listeners[evt.type] || []).slice()) listener.call(node, evt); }
    let view = null;
    for (let n = el; n && !view; n = n.parentNode) { if (n.ownerDocument && n.ownerDocument.defaultView) view = n.ownerDocument.defaultView; }
    if (view && view !== el && typeof view.dispatchEvent === 'function') view.dispatchEvent(evt);
    return true;
  };
  el.querySelectorAll = (selector) => {
    const match = selectorMatcher(selector);
    const out = [];
    const visit = (node) => { for (const child of node.children || []) { if (match(child)) out.push(child); visit(child); } };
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
      else if (name === 'id') node.id = value;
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
  box.className = 'conversation-turn-list';
  return box;
}

// N1: the page's outermost bubble target. `DisclosureState.bind` installs its final-state read here, so
// a box mounted under this window gets the browser's real ordering (node chain first, then window).
function makeWindow() {
  const win = makeEl('div');
  win.className = 'stub-window';
  return win;
}

function withWindow(node, win) {
  node.ownerDocument = { defaultView: win };
  return node;
}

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
// The page's own escaper (the renderer emits `data-raw-json="…"` with the quotes escaped by it; an
// identity escaper would emit raw quotes and no stub could parse the tag).
function escHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
globalThis.escHtml = escHtml;
globalThis.window = { document: fakeDocument() };
globalThis.document = globalThis.window.document;
if (typeof globalThis.DOMPurify === 'undefined') globalThis.DOMPurify = undefined;
globalThis.DisclosureState = DisclosureState;
Object.assign(globalThis, require('../public/js/core/message-origin.js'));
globalThis.TurnActivityFold = require('../public/js/core/turn-activity-fold.js');
delete require.cache[require.resolve('../public/js/message-renderer.js')];
const MR = require('../public/js/message-renderer.js');
// N2: an inline handler's body is compiled in GLOBAL scope, so a card whose `onclick` mentions `MR`
// (the compact-summary card does) needs the renderer to be the page global it is in the browser.
globalThis.MR = MR;

const SID = 'sess-kinds';

// ── the way a user toggles a host: the host's own handler runs, then the delegated bind records ───
// The string renderers emit an INLINE onclick; the stub does not execute it, so it is attached here
// as the browser would attach it (on the host itself, bubble phase, before the ancestor's listener).

// N1: `bind` records the FINAL state of the dispatch from a `window` bubble listener, so a plain
// synchronous dispatch is enough — the store wrote before `dispatchEvent` returns.
function userToggleClassHost(root, host, inline) {
  host.addEventListener('click', inline || (() => host.classList.toggle('expanded')));
  host.dispatchEvent({ type: 'click' });
}

function detailsToggle(details) {
  details.open = !details.open;
  details.dispatchEvent({ type: 'toggle' });
}

function openHostOf(box, selector) {
  return box.querySelector(selector);
}

// ── fixtures ──────────────────────────────────────────────────────────────────────────────────────
const LONG = 'A long body that is clearly more than the eighty character alias threshold. '.repeat(4);

/** Render `html`, bind the store on the root, toggle the host open, and assert the store recorded it. */
function toggleThenCheckStored(renderHtml, hostSelector, kind, inlineToggle) {
  DisclosureState._reset();
  const box = makeBox();
  mountInto(box, renderHtml);
  DisclosureState.bind(box, () => SID);
  const host = box.querySelector(hostSelector);
  assert.ok(host, hostSelector + ' renders');
  assert.equal(host.dataset.disclosureKind, kind, hostSelector + ' carries the kind');
  assert.ok(host.dataset.disclosureKey || host.dataset.disclosureAlias, hostSelector + ' carries an identity');
  if (host.tagName === 'DETAILS') detailsToggle(host);
  else userToggleClassHost(box, host, inlineToggle);
  assert.equal(DisclosureState.isOpen(SID, kind, host.dataset.disclosureKey || '', host.dataset.disclosureAlias || ''), true,
    'the store recorded the toggle for ' + hostSelector);
  return host;
}

/** Re-render the SAME html into a FRESH root, apply, and assert the host came back open. */
function assertReapplied(renderHtml, hostSelector, kind) {
  const fresh = makeBox();
  mountInto(fresh, renderHtml);
  const opened = DisclosureState.apply(fresh, SID);
  const host = fresh.querySelector(hostSelector);
  assert.ok(opened >= 1, 'apply opened at least one host for ' + hostSelector);
  if (kind === 'conv-tools') assert.notEqual(host.children[1].style.display, 'none', 'conv-tools body is shown again');
  else if (host.tagName === 'DETAILS') assert.equal(host.open, true, hostSelector + ' is open again');
  else assert.equal(host.classList.contains('expanded'), true, hostSelector + ' is expanded again');
  return host;
}

// ══ Thought (init/02.js renderThinkingHtml) ═══════════════════════════════════════════════════

test('(thought): the thinking block re-opens after a re-render + apply', () => {
  const m = { role: 'assistant', stableKey: 'sk-think', text: LONG, timestamp: '2026-11-26T10:00:00.000Z' };
  const html = MR.renderThinkingHtml(m, 0, {});
  toggleThenCheckStored(html, '.review-msg.thinking-block', 'thought');
  assertReapplied(html, '.review-msg.thinking-block', 'thought');
});

// ══ Context (init/02.js renderContextNoteHtml) ════════════════════════════════════════════════

test('(context): the context note re-opens after a re-render + apply', () => {
  const record = { role: 'user', stableKey: 'sk-ctx', provenance: 'subagent', text: LONG, timestamp: '2026-11-26T10:00:00.000Z' };
  const html = MR.renderContextNoteHtml(record, 0);
  toggleThenCheckStored(html, '.review-msg.context-note', 'context');
  assertReapplied(html, '.review-msg.context-note', 'context');
});

// ══ Compact summary CARD (a <div>, class toggle) ══════════════════════════════════════════════

test('(compact card): the compact-summary <div> re-opens after a re-render + apply', () => {
  const m = { role: 'assistant', stableKey: 'sk-compact', text: LONG, timestamp: '2026-11-26T10:00:00.000Z' };
  const html = MR.renderCompactSummaryHtml(m, 0, {});
  toggleThenCheckStored(html, '.review-msg.compact-summary', 'compact');
  assertReapplied(html, '.review-msg.compact-summary', 'compact');
});

// ══ Tool card (init/02.js renderToolCardHtml) ═════════════════════════════════════════════════

test('(tool): the tool card re-opens after a re-render + apply', () => {
  const call = { role: 'assistant', stableKey: 'sk-tool', text: '[Tool: Bash]\n' + LONG, timestamp: '2026-11-26T10:00:00.000Z', metadata: { kind: 'tool_call', tool: 'Bash' } };
  const html = MR.renderToolCardHtml(call, null, 0);
  toggleThenCheckStored(html, '.review-msg.tool-card', 'tool');
  assertReapplied(html, '.review-msg.tool-card', 'tool');
});

// ══ Unknown kind (init/03.js renderUnknownKindHtml → kind `context`) ══════════════════════════

test('(unknown kind → context): re-opens after a re-render + apply', () => {
  const m = { role: 'system', stableKey: 'sk-unknown', text: LONG, timestamp: '2026-11-26T10:00:00.000Z' };
  const html = MR.renderUnknownKindHtml(m, 0, { kindHint: 'mystery' });
  toggleThenCheckStored(html, '.review-msg.unknown-kind', 'context');
  assertReapplied(html, '.review-msg.unknown-kind', 'context');
});

// ══ The renderReviewMsg branches (skill / local-cmd / tool-result / summary) ═══

test('(skill): the skill body re-opens after a re-render + apply', () => {
  const m = { role: 'user', stableKey: 'sk-skill', text: LONG, timestamp: '2026-11-26T10:00:00.000Z' };
  const html = MR.renderReviewMsg(m, 0, 'skill-body');
  toggleThenCheckStored(html, '.review-msg.skill-body', 'skill');
  assertReapplied(html, '.review-msg.skill-body', 'skill');
});

test('(local-cmd): the local command row re-opens after a re-render + apply', () => {
  const m = { role: 'system', stableKey: 'sk-local', text: LONG, timestamp: '2026-11-26T10:00:00.000Z' };
  const html = MR.renderReviewMsg(m, 0, 'local-cmd');
  toggleThenCheckStored(html, '.review-msg.local-cmd', 'local-cmd');
  assertReapplied(html, '.review-msg.local-cmd', 'local-cmd');
});

test('(tool-result): the tool result row re-opens after a re-render + apply', () => {
  const m = { role: 'system', stableKey: 'sk-tr', text: LONG, timestamp: '2026-11-26T10:00:00.000Z' };
  const html = MR.renderReviewMsg(m, 0, 'tool-result');
  toggleThenCheckStored(html, '.review-msg.tool-result', 'tool-result');
  assertReapplied(html, '.review-msg.tool-result', 'tool-result');
});

test('(summary): the summary row re-opens after a re-render + apply', () => {
  const m = { role: 'system', stableKey: 'sk-sum', text: LONG, timestamp: '2026-11-26T10:00:00.000Z' };
  const html = MR.renderReviewMsg(m, 0, 'summary');
  toggleThenCheckStored(html, '.review-msg.summary', 'summary');
  assertReapplied(html, '.review-msg.summary', 'summary');
});

// ══ Groups: thought group / warning group (first member record) ═══════════════════════════════

test('(thought group): a multi-member thought group re-opens after a re-render + apply', () => {
  const g = { type: 'thought', items: [
    { m: { role: 'assistant', stableKey: 'sk-g1', text: LONG }, i: 0, stripped: LONG },
    { m: { role: 'assistant', stableKey: 'sk-g2', text: 'second' }, i: 1, stripped: 'second' },
  ] };
  const html = MR.renderGroup(g);
  const host = toggleThenCheckStored(html, '.thought-group', 'thought');
  assert.equal(host.dataset.disclosureKey, 'id:sk-g1', 'the group keys on its FIRST member');
  assertReapplied(html, '.thought-group', 'thought');
});

test('(warning group): the codex warning group re-opens after a re-render + apply', () => {
  const items = [{ m: { role: 'system', stableKey: 'sk-warn', text: LONG, timestamp: '2026-11-26T10:00:00.000Z' } }];
  const html = MR.renderCodexWarningGroup(items);
  toggleThenCheckStored(html, '.codex-warning-group', 'summary');
  assertReapplied(html, '.codex-warning-group', 'summary');
});

// ══ "Tools (N)" conv-collapsible — inline style.display + chevron, not a class ═══════════════

test('(conv-tools): the "Tools (N)" block re-opens after a re-render + apply', () => {
  DisclosureState._reset();
  const record = { role: 'assistant', stableKey: 'sk-tools' };
  const build = () => {
    const body = document.createElement('div');
    body.style.cssText = 'padding-left:12px';
    const wrap = MR._buildCollapsible('Tools (2)', '#a0d4a0', 'Bash, Read', body, record);
    // The host is the wrap; the real caller appends it to the turn card.
    const card = makeEl('div');
    card.appendChild(wrap);
    return { card, wrap, body };
  };
  const first = build();
  DisclosureState.bind(first.card, () => SID);
  // The header's own click handler is attached by _buildCollapsible; fire it.
  first.wrap.children[0].dispatchEvent({ type: 'click' });
  assert.equal(first.wrap.dataset.disclosureKind, 'conv-tools');
  assert.equal(DisclosureState.isOpen(SID, 'conv-tools', 'id:sk-tools', ''), true, 'the store recorded the conv-tools toggle');
  // A fresh mount of the same record restores it.
  const second = build();
  const opened = DisclosureState.apply(second.card, SID);
  assert.equal(opened, 1);
  assert.notEqual(second.body.style.display, 'none', 'the body is shown again');
  assert.equal(second.wrap.classList.contains('expanded'), true);
  // And it stays closed for a different record (kind isolation).
  assert.equal(DisclosureState.isOpen(SID, 'conv-tools', 'id:other', ''), false);
});

// ══ The <details> hosts: compaction summary + Memda provider details ════════════════════════

test('(compact <details>): the compaction summary re-opens after a re-render + apply', () => {
  DisclosureState._reset();
  const record = { stableKey: 'sk-compct', text: 'Summary body', inlineCompaction: true, createdAtMs: 1, timestamp: '2026-11-26T10:00:00.000Z' };
  const build = () => {
    const body = makeEl('div');
    MR._populateConversationTurnBody(body, { _order: [{ type: 'context', record }] });
    return body;
  };
  const box = build();
  DisclosureState.bind(box, () => SID);
  const details = box.querySelector('details.conversation-compaction-summary');
  assert.ok(details, 'the compaction <details> renders');
  assert.equal(details.dataset.disclosureKind, 'compact');
  detailsToggle(details);
  assert.equal(DisclosureState.isOpen(SID, 'compact', details.dataset.disclosureKey || '', details.dataset.disclosureAlias || ''), true);
  const fresh = build();
  assert.equal(DisclosureState.apply(fresh, SID) >= 1, true);
  assert.equal(fresh.querySelector('details.conversation-compaction-summary').open, true, 'the summary is open again');
});

test('(memda-err <details>): the provider details re-open after a re-render + apply', () => {
  const m = {
    role: 'system', stableKey: 'sk-werr', timestamp: '2026-11-26T10:00:00.000Z', text: '[Memda error] provider failed',
    metadata: { providerError: { title: 'AI provider failed', userMessage: 'Something broke', rawMessage: 'RAW-PROVIDER-DETAILS' } },
  };
  const html = MR.renderReviewMsg(m, 0, 'memda-error');
  const host = toggleThenCheckStored(html, 'details.memda-error-details', 'memda-err');
  assert.equal(host.tagName, 'DETAILS');
  assertReapplied(html, 'details.memda-error-details', 'memda-err');
});

// ══ bind's host lookup ════════════════════════════════════════════════════════════════════════════

test('bind: a Show-more button separated from its .msg-text by an attachment still finds the host', () => {
  DisclosureState._reset();
  const box = makeBox();
  mountInto(box, '<div class="msg-text collapsed" data-disclosure-kind="msg" data-disclosure-key="id:att"></div>'
    + '<div class="attachment"></div>'
    + '<button class="msg-expand visible">Show more</button>');
  DisclosureState.bind(box, () => SID);
  const btn = box.querySelector('.msg-expand');
  const host = box.querySelector('.msg-text');
  host.classList.remove('collapsed'); // what the page's own handler does to the host
  btn.dispatchEvent({ type: 'click' });
  assert.equal(DisclosureState.isOpen(SID, 'msg', 'id:att', ''), true, 'the host was located past the attachment');
});

// ══ The Conversation hosts (init/04.js renderConversationEvent) ═══════════════════════════════
// The Conversation twin of every Review row. `renderConversationEvent` builds its own DOM hosts and
// toggles `expanded` with a private click listener; before the fix they carried no
// `data-disclosure-*` attributes, so `bind` never recorded the toggle and `apply` never restored it.

function conversationToggleThenCheckStored(evt, hostSelector, kind, clickSelector) {
  DisclosureState._reset();
  const box = makeBox();
  DisclosureState.bind(box, () => SID);
  const host = MR.renderConversationEvent(evt);
  assert.ok(host, 'renderConversationEvent returns an element for ' + hostSelector);
  box.appendChild(host);
  const found = box.querySelector(hostSelector);
  assert.ok(found, hostSelector + ' renders in the Conversation event');
  assert.equal(found.dataset.disclosureKind, kind, hostSelector + ' carries the kind');
  assert.ok(found.dataset.disclosureKey || found.dataset.disclosureAlias, hostSelector + ' carries an identity');
  const target = clickSelector ? found.querySelector(clickSelector) : found;
  assert.ok(target, (clickSelector || 'the host') + ' is present inside ' + hostSelector);
  // The host's own toggle runs first and `bind` reads the FINAL state — from its `window` bubble
  // listener, i.e. after the whole dispatch, still synchronously (N1).
  target.dispatchEvent({ type: 'click' });
  assert.equal(found.classList.contains('expanded'), true, hostSelector + ' toggled open');
  assert.equal(DisclosureState.isOpen(SID, kind, found.dataset.disclosureKey || '', found.dataset.disclosureAlias || ''), true,
    'the store recorded the Conversation toggle for ' + hostSelector);
  return found;
}

function assertConversationReapplied(evt, hostSelector, kind) {
  const fresh = makeBox();
  const host = MR.renderConversationEvent(evt);
  assert.ok(host, 'the re-render returns an element for ' + hostSelector);
  fresh.appendChild(host);
  const opened = DisclosureState.apply(fresh, SID);
  assert.ok(opened >= 1, 'apply opened at least one host for ' + hostSelector);
  const found = fresh.querySelector(hostSelector);
  assert.equal(found.classList.contains('expanded'), true, hostSelector + ' (' + kind + ') is expanded again');
  return found;
}

const CONV_SKILL_TEXT = 'Base directory for this skill: /tmp/skills/demo\n\n' + LONG;
const CONV_LOCAL_CMD_TEXT = '<local-command-stdout>\n' + LONG + '\n</local-command-stdout>';
const CONV_TOOL_RESULT_TEXT = '### Result\n- ' + LONG + '\n### Ran Playwright code\n```js\n1\n```';

test('skill case: the Conversation skill body re-opens after a re-render + apply', () => {
  const evt = { type: 'user', timestamp: '2026-11-26T10:00:00.000Z', data: { stableKey: 'conv-skill', text: CONV_SKILL_TEXT } };
  conversationToggleThenCheckStored(evt, '.review-msg.skill-body', 'skill');
  assertConversationReapplied(evt, '.review-msg.skill-body', 'skill');
});

test('local-cmd case: the Conversation local-command row re-opens after a re-render + apply', () => {
  const evt = { type: 'user', timestamp: '2026-11-26T10:00:00.000Z', data: { stableKey: 'conv-local', text: CONV_LOCAL_CMD_TEXT } };
  conversationToggleThenCheckStored(evt, '.review-msg.local-cmd', 'local-cmd');
  assertConversationReapplied(evt, '.review-msg.local-cmd', 'local-cmd');
});

test('tool-result row case: the Conversation tool-result row re-opens after a re-render + apply', () => {
  const evt = { type: 'user', timestamp: '2026-11-26T10:00:00.000Z', data: { stableKey: 'conv-tr', text: CONV_TOOL_RESULT_TEXT } };
  conversationToggleThenCheckStored(evt, '.review-msg.tool-result', 'tool-result');
  assertConversationReapplied(evt, '.review-msg.tool-result', 'tool-result');
});

test('thought group case: the Conversation self-thought group re-opens after a re-render + apply', () => {
  const evt = { type: 'assistant', timestamp: '2026-11-26T10:00:00.000Z', data: { stableKey: 'conv-thought', text: '[Tool: Read] Let me look at the file.' } };
  const host = conversationToggleThenCheckStored(evt, '.thought-group', 'thought');
  assert.equal(host.dataset.disclosureKey, 'id:conv-thought', 'the group keys on its own record');
  assertConversationReapplied(evt, '.thought-group', 'thought');
});

test('tool_result group case: the Conversation tool-result group re-opens after a re-render + apply', () => {
  const evt = { type: 'tool_result', timestamp: '2026-11-26T10:00:00.000Z', data: { kind: 'tool_result', stableKey: 'conv-trgrp', text: LONG } };
  conversationToggleThenCheckStored(evt, '.thought-group.tool-result-group', 'tool-result');
  assertConversationReapplied(evt, '.thought-group.tool-result-group', 'tool-result');
});

test('summary row case: the Conversation summary row re-opens after a re-render + apply', () => {
  const evt = { type: 'system', timestamp: '2026-11-26T10:00:00.000Z', data: { stableKey: 'conv-sum', text: LONG } };
  conversationToggleThenCheckStored(evt, '.review-msg.summary', 'summary', '.msg-header');
  const host = assertConversationReapplied(evt, '.review-msg.summary', 'summary');
  // The summary host's own header is its role=button, so aria-expanded lands there.
  assert.equal(host.querySelector('.msg-header').getAttribute('aria-expanded'), 'true',
    'the summary header reports aria-expanded after apply');
});

// ══ aria-expanded on a host that IS the role=button (the tool card) ═══════════════════════════

test('a tool card (host === role=button) gets aria-expanded on itself', () => {
  DisclosureState._reset();
  const call = { role: 'assistant', stableKey: 'sk-f5', text: '[Tool: Bash]\n' + LONG, timestamp: '2026-11-26T10:00:00.000Z', metadata: { kind: 'tool_call', tool: 'Bash' } };
  const html = MR.renderToolCardHtml(call, null, 0);
  const box = makeBox();
  mountInto(box, html);
  DisclosureState.bind(box, () => SID);
  const card = box.querySelector('.review-msg.tool-card');
  assert.ok(card, 'the tool card renders');
  assert.equal(card.getAttribute('role'), 'button', 'the tool card host IS the role=button');
  assert.equal(card.dataset.disclosureKind, 'tool');
  userToggleClassHost(box, card); // the card's own inline onclick flips `expanded`
  assert.equal(card.getAttribute('aria-expanded'), 'true', 'the click path syncs aria-expanded on the host itself');
  // The apply path syncs the same attribute.
  const fresh = makeBox();
  mountInto(fresh, html);
  assert.equal(DisclosureState.apply(fresh, SID), 1);
  assert.equal(fresh.querySelector('.review-msg.tool-card').getAttribute('aria-expanded'), 'true',
    'the apply path syncs aria-expanded on the host itself');
});

// ══ A freshly rendered durable row is re-applied after the live->durable replace ══════════════
// `_commitReviewStreamEvent` swaps the live row for the durable one (`existing.replaceWith(newEl)`).
// The durable row must inherit the open state the live row's record already owns (`apply(newEl,
// sessionId)`), and it must happen immediately after the swap — before the coordinator re-indexes.

const STREAM_PATH = path.join(ROOT, 'public', 'js', 'stream-view.js');
const STREAM_SOURCE = fs.readFileSync(STREAM_PATH, 'utf8');

function driveCommitReviewReplace(msg, sessionId) {
  const replaced = { value: null, expandedAtIndexTime: null };
  const existing = makeEl('div');
  existing.className = 'review-msg assistant';
  existing.replaceWith = (node) => { replaced.value = node; };
  const coordinator = {
    findNode: () => existing,
    unindexSubtree() {},
    indexSubtree: (node) => { replaced.expandedAtIndexTime = node.classList.contains('expanded'); },
    trackRenderedTurn() {},
  };
  const context = vm.createContext({
    console,
    DisclosureState,
    _streamState: { _parentUuidSeen: new Map() },
    STREAM_SEEN_SET_LIMIT: 100,
    _createBoundedSeenSet: () => new Set(),
    _syncPromptNavFromStreamEvent() {},
    _assignConversationParentUuid() {},
    _markConversationEventSeen() {},
    _linkConversationDocumentReferences() {},
    _trackCoordinatorRenderedTurn() {},
    renderConversationEvent: (m) => MR.renderConversationEvent(m),
  });
  vm.runInContext(
    extractFunctionSource(STREAM_SOURCE, '_commitReviewStreamEvent', { kind: 'function', sourcePath: STREAM_PATH }).text,
    context, { filename: 'stream-view.js#_commitReviewStreamEvent' });
  context._commitReviewStreamEvent(sessionId, makeEl('div'), msg, coordinator);
  return replaced;
}

test('_commitReviewStreamEvent applies the store to the freshly rendered row after replaceWith', () => {
  DisclosureState._reset();
  const evt = { type: 'system', timestamp: '2026-11-26T10:00:00.000Z', data: { stableKey: 'sk-f2', text: LONG } };
  // What the live row's record already stored (the id the durable row will carry).
  const probe = MR.renderConversationEvent(evt);
  DisclosureState.remember(probe, true, 'sess-f2');
  const replaced = driveCommitReviewReplace(evt, 'sess-f2');
  assert.ok(replaced.value, 'the replace path produced a new row');
  assert.equal(replaced.value.classList.contains('expanded'), true,
    'a freshly rendered durable row comes back open (apply follows replaceWith)');
  assert.equal(replaced.expandedAtIndexTime, true,
    'apply ran before the coordinator re-indexed the new row');
});

test('source pin: DisclosureState.apply follows existing.replaceWith in _commitReviewStreamEvent', () => {
  const src = extractFunctionSource(STREAM_SOURCE, '_commitReviewStreamEvent', { kind: 'function', sourcePath: STREAM_PATH }).text;
  const replaceAt = src.indexOf('existing.replaceWith(newEl)');
  const applyAt = src.indexOf('DisclosureState.apply(newEl, sessionId)');
  assert.ok(replaceAt >= 0, 'the replace path is present');
  assert.ok(applyAt > replaceAt, 'apply is called after the swap in source order');
});

// ══ The desktop Show-more toggle ═══════════════════════════════════════════════════════

function loadDesktopRealm() {
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    window: { DisclosureState },
    DisclosureState, // a browser global (window.DisclosureState is a bare global in the page)
    state: { reviewingSessionId: 'sess-desktop' },
  });
  vm.runInContext(extractFunctionSource(INDEX_SOURCE, 'toggleMsgExpand', { kind: 'function', sourcePath: INDEX_PATH }).text, context, { filename: 'index.html#toggleMsgExpand' });
  return context;
}

const DESKTOP_HTML = '<div class="msg-text collapsed" data-disclosure-kind="msg" data-disclosure-key="id:d1"></div>'
  + '<button class="msg-expand visible">Show more</button>';

test('toggleMsgExpand records the desktop session id and the reply stays open after apply', () => {
  DisclosureState._reset();
  const desktop = loadDesktopRealm();
  const box = makeBox();
  mountInto(box, DESKTOP_HTML);
  const btn = box.querySelector('.msg-expand');
  const textEl = btn.previousElementSibling;

  assert.equal(desktop.toggleMsgExpand(btn), undefined);
  assert.equal(textEl.classList.contains('collapsed'), false, 'the host opened');
  assert.equal(btn.textContent, 'Show less');
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  assert.equal(DisclosureState.isOpen('sess-desktop', 'msg', 'id:d1', ''), true, 'recorded under state.reviewingSessionId');

  // Re-render the same row into a fresh root and restore.
  const fresh = makeBox();
  mountInto(fresh, DESKTOP_HTML);
  assert.equal(DisclosureState.apply(fresh, 'sess-desktop'), 1);
  const freshBtn = fresh.querySelector('.msg-expand');
  assert.equal(freshBtn.previousElementSibling.classList.contains('collapsed'), false);
  assert.equal(freshBtn.textContent, 'Show less');

  // Toggling it closed again clears the entry.
  desktop.toggleMsgExpand(freshBtn);
  assert.equal(DisclosureState.isOpen('sess-desktop', 'msg', 'id:d1', ''), false);
});

// ══ The double toggle on a DOM-built review row ═══════════════════════════════════════════════
// `public/index.html` has a DOCUMENT-level click/keydown handler for the review pane
// (`#review-messages .thought-group, .review-msg.skill-body, .local-cmd, .tool-result, .summary`).
// It was written for the STRING-rendered rows, whose inline `onclick` DOMPurify strips — but
// `renderConversationEvent` (init/04.js) and `_buildConversationSummaryRow`/`_wireSummaryToggle`
// (parts/03-functions.js) build the SAME rows as DOM with their own listener. So one click toggled
// twice: the row's own listener flipped `expanded`, then the document handler flipped it back. The row
// never visibly opened, and `bind`'s container listener — which sits between the two in the dispatch
// order — recorded the INTERMEDIATE state ("open"), so a later `apply` popped it open on its own.
//
// Two halves: (a) a DOM-built row marks itself (`__ctmOwnToggle`) and the document handler skips it;
// (b) `bind` records the FINAL state of the dispatch from a listener on the page's `window` — the
// outermost bubble target, so it runs after every element-level and document-level listener, with no
// timer and no microtask (a microtask checkpoint would run between listener callbacks and could still
// see the document handler's flip).

function loadIndexArrow(name) {
  const source = extractFunctionSource(INDEX_SOURCE, name, { kind: 'arrow', sourcePath: INDEX_PATH }).text;
  const context = vm.createContext({ console });
  // The extracted text declares the arrow; evaluating it as the script's completion value hands it back.
  return vm.runInContext(source + '\n;' + name, context, { filename: 'index.html#' + name });
}

/**
 * N2: a browser COMPILES an `onclick="…"` attribute into a listener on that element (`this` = the
 * element, `event` = the event) — which is why a card hydrated through `innerHTML` toggles when it is
 * clicked even though nothing called `addEventListener` on it directly. The stub keeps such attributes
 * as inert strings, so compile them here exactly the way the HTML spec does.
 */
function installInlineHandlers(node) {
  if (!node || node.nodeType !== 1) return;
  for (const type of ['click', 'keydown']) {
    const src = typeof node.getAttribute === 'function' ? node.getAttribute('on' + type) : null;
    if (!src) continue;
    // eslint-disable-next-line no-new-func — compiling the renderer's OWN inline-handler source (trusted, no interpolation)
    const compiled = new Function('event', src);
    node.addEventListener(type, (event) => compiled.call(node, event));
  }
  for (const child of node.children || []) installInlineHandlers(child);
}

/**
 * A document stub carrying the REAL index.html review handlers, with a `#review-messages` box under it
 * and a window the stub's dispatch reaches last (node chain → document → window).
 */
function makeReviewDocument() {
  const win = makeWindow();
  const doc = makeEl('div');
  withWindow(doc, win);
  doc.addEventListener('click', loadIndexArrow('onReviewGroupClick'));
  doc.addEventListener('keydown', loadIndexArrow('onReviewGroupKeydown'));
  const box = makeEl('div');
  box.id = 'review-messages';
  doc.appendChild(box);
  withWindow(box, win);
  return { doc, box, win };
}

/** Click `host` (or `clickSelector` inside it) once, then again — both reads are synchronous. */
function driveReviewRowTwice(evt, hostSelector, kind, clickSelector) {
  DisclosureState._reset();
  const { box, win } = makeReviewDocument();
  DisclosureState.bind(box, () => SID);
  const row = MR.renderConversationEvent(evt);
  assert.ok(row, 'renderConversationEvent returns an element for ' + hostSelector);
  box.appendChild(row);
  const host = box.querySelector(hostSelector);
  assert.ok(host, hostSelector + ' renders inside #review-messages');
  const target = clickSelector ? host.querySelector(clickSelector) : host;
  assert.ok(target, (clickSelector || 'the host') + ' is clickable inside ' + hostSelector);
  const key = 'id:' + evt.data.stableKey;

  target.dispatchEvent({ type: 'click' });
  assert.equal(host.classList.contains('expanded'), true, 'ONE click opens ' + hostSelector + ' (the document handler must not flip it back)');
  assert.equal(DisclosureState.isOpen(SID, kind, key, ''), true, 'the store recorded "open" for ' + hostSelector);

  target.dispatchEvent({ type: 'click' });
  assert.equal(host.classList.contains('expanded'), false, 'a second click closes ' + hostSelector);
  assert.equal(DisclosureState.isOpen(SID, kind, key, ''), false, 'the store recorded "closed" for ' + hostSelector);
  // The final-state read lives on the window, once per window — not a timer per click.
  assert.equal(win.__ctmDisclosureWindowBound, true, 'bind installs its final-state read on the window');
  return host;
}

test('case a: a DOM-built Conversation row toggles once per click with the REAL index.html handler', () => {
  const skill = driveReviewRowTwice(
    { type: 'user', timestamp: '2026-11-26T10:00:00.000Z', data: { stableKey: 'n1-skill', text: CONV_SKILL_TEXT } },
    '.review-msg.skill-body', 'skill');
  assert.equal(skill.__ctmOwnToggle, true, 'the skill row marks itself as owning its click toggle');
  const summary = driveReviewRowTwice(
    { type: 'system', timestamp: '2026-11-26T10:00:00.000Z', data: { stableKey: 'n1-summary', text: LONG } },
    '.review-msg.summary', 'summary', '.msg-header');
  assert.equal(summary.__ctmOwnToggle, true, 'the summary row marks itself as owning its click toggle');
  assert.equal(summary.__ctmOwnKeyToggle, true, 'the summary row also owns its Enter/Space toggle (its header)');
});

test('case a: a DOM-built thought group toggles once per click with the REAL index.html handler', () => {
  const group = driveReviewRowTwice(
    { type: 'assistant', timestamp: '2026-11-26T10:00:00.000Z', data: { stableKey: 'n1-thought', text: '[Tool: Read] Let me look at the file.' } },
    '.thought-group', 'thought');
  assert.equal(group.__ctmOwnToggle, true, 'the thought group marks itself as owning its click toggle');
  // No own keydown on this row: the document keydown handler must stay its only keyboard toggle.
  assert.equal(group.__ctmOwnKeyToggle, undefined, 'the thought group leaves the keyboard toggle to the document handler');
});

test('case b: a host toggled twice in one dispatch is stored as its FINAL state', () => {
  DisclosureState._reset();
  const { doc, box } = makeReviewDocument();
  DisclosureState.bind(box, () => SID);
  const evt = { type: 'system', timestamp: '2026-11-26T10:00:00.000Z', data: { stableKey: 'n1-twice', text: LONG } };
  const row = MR.renderConversationEvent(evt);
  box.appendChild(row);
  // Two independent toggles in ONE dispatch, the second on an ancestor — so it runs AFTER the
  // delegated listener and after the page's own document handler, exactly like the real flip-flop.
  row.addEventListener('click', () => row.classList.toggle('expanded'));
  doc.addEventListener('click', () => row.classList.toggle('expanded'));
  // The read is timerless: count any timer a dispatch would schedule (there must be none).
  const realSetTimeout = globalThis.setTimeout;
  let timers = 0;
  globalThis.setTimeout = (...args) => { timers += 1; return realSetTimeout(...args); };
  try { row.dispatchEvent({ type: 'click' }); } finally { globalThis.setTimeout = realSetTimeout; }
  assert.equal(timers, 0, 'the final-state read schedules no timer');
  assert.equal(row.classList.contains('expanded'), false, 'two toggles net to closed');
  assert.equal(DisclosureState.isOpen(SID, 'summary', 'id:n1-twice', ''), false,
    'the store holds the final state, not the intermediate one the delegated listener saw');
});

test('case b: a keyboard toggle on a review row is recorded too', () => {
  DisclosureState._reset();
  const { box } = makeReviewDocument();
  DisclosureState.bind(box, () => SID);
  const evt = { type: 'system', timestamp: '2026-11-26T10:00:00.000Z', data: { stableKey: 'n1-key', text: LONG } };
  const row = MR.renderConversationEvent(evt);
  box.appendChild(row);
  const header = row.querySelector('.msg-header');
  header.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {} });
  assert.equal(row.classList.contains('expanded'), true, 'Enter opens the summary row exactly once');
  assert.equal(DisclosureState.isOpen(SID, 'summary', 'id:n1-key', ''), true, 'the keyboard toggle is recorded');
});

// ══ The hydrated STRING card (`_cardElFromHtml`, init/02.js) ══════════════════════════════════
// `renderConversationEvent`'s meta branch returns `MR._cardElFromHtml(renderMetaCardHtml(...))` — an
// element whose HTML was assigned to `template.innerHTML`. That path does NOT run through DOMPurify, so
// an emitted `onclick="this.classList.toggle('expanded')"` stays a LIVE attribute and the card toggles
// itself. It carries no `__ctmOwnToggle` (nothing called `addEventListener` on it directly), so the
// The first-pass marker alone could not see it: the page handler toggled it a second time, the row never
// visibly opened, and `bind` recorded the intermediate "open". (The compact-summary card —
// init/02.js renderCompactSummaryHtml, class `review-msg skill-body` — has the same shape.) The page
// handler therefore skips any row that still HAS a live inline handler, and leaves a row whose handler
// a sanitizer stripped to toggle exactly once through itself.

/** The record the page handler's second guard exists for: a structured v1 capture of an unknown kind. */
const UNKNOWN_KIND_EVT = {
  type: 'system',
  timestamp: '2026-11-26T10:00:00.000Z',
  data: {
    stableKey: 'n2-unknown',
    msgIdx: 3,
    text: 'An unrecorded event body.',
    metadata: { v: 1, kind: 'mystery_event', raw: LONG },
  },
};

/** The store's verdict for the host as the DOM describes it (kind + key-or-alias). */
function storeOpenFor(host) {
  return DisclosureState.isOpen(SID, host.dataset.disclosureKind || '', host.dataset.disclosureKey || '', host.dataset.disclosureAlias || '');
}

/** Mount the real hydrated unknown-kind card under #review-messages, with the real page handlers. */
function mountUnknownKindCard() {
  DisclosureState._reset();
  const { box } = makeReviewDocument();
  DisclosureState.bind(box, () => SID);
  const card = MR.renderConversationEvent(UNKNOWN_KIND_EVT);
  assert.ok(card, 'the meta branch renders a card for a v1 capture whose kind is unknown');
  installInlineHandlers(card); // the browser compiles `onclick=`/`onkeydown=` into listeners on the element
  box.appendChild(card);
  return card;
}

test('ONE click opens the hydrated unknown-kind card, and the store says open', () => {
  const card = mountUnknownKindCard();
  assert.equal(card.dataset.msgIdx, '3', 'the record went through renderConversationEvent’s meta branch (renderUnknownKindHtml)');
  assert.equal(card.classList.contains('review-msg') && card.classList.contains('local-cmd') && card.classList.contains('unknown-kind'), true,
    'the card is the `.review-msg.local-cmd.unknown-kind` shape the page handler selects');
  assert.equal(card.hasAttribute('onclick'), true, 'its inline onclick survived hydration (this path is not sanitized)');
  assert.equal(card.dataset.disclosureKind, 'context', 'the card is a `context` disclosure host');
  assert.ok(card.dataset.disclosureAlias || card.dataset.disclosureKey, 'the card carries an identity');

  card.querySelector('.msg-header').dispatchEvent({ type: 'click' });
  assert.equal(card.classList.contains('expanded'), true, 'ONE click opens the card (the page handler must not flip it back)');
  assert.equal(storeOpenFor(card), true, 'the store recorded "open"');

  card.querySelector('.msg-header').dispatchEvent({ type: 'click' });
  assert.equal(card.classList.contains('expanded'), false, 'a second click closes it');
  assert.equal(storeOpenFor(card), false, 'the store recorded "closed"');
});

test('Enter toggles the hydrated unknown-kind card exactly once', () => {
  const card = mountUnknownKindCard();
  card.querySelector('.msg-header').dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {} });
  assert.equal(card.classList.contains('expanded'), true, 'Enter opens the card exactly once');
  assert.equal(storeOpenFor(card), true, 'the store recorded the keyboard toggle');
  card.querySelector('.msg-header').dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {} });
  assert.equal(card.classList.contains('expanded'), false, 'a second Enter closes it');
  assert.equal(storeOpenFor(card), false, 'the store recorded "closed"');
});

test('a row whose inline handler was stripped still toggles exactly once through the page handler', () => {
  DisclosureState._reset();
  const { box } = makeReviewDocument();
  DisclosureState.bind(box, () => SID);
  // The same row after a sanitizer removed `onclick`/`onkeydown`: same classes, same identity, no
  // handler of its own — so the page handler is its ONLY toggle and must keep working.
  mountInto(box, '<div class="review-msg local-cmd" data-disclosure-kind="local-cmd" data-disclosure-key="id:n2-sanitized">'
    + '<div class="msg-header"><span class="msg-role">Local stdout</span></div>'
    + '<div class="msg-text"><pre><code>body</code></pre></div></div>');
  const row = box.querySelector('.review-msg.local-cmd');
  assert.ok(row, 'the sanitized-shaped row is mounted');
  assert.equal(row.hasAttribute('onclick'), false, 'no inline handler survived');
  assert.equal(row.hasAttribute('onkeydown'), false, 'no inline keydown survived either');

  row.querySelector('.msg-header').dispatchEvent({ type: 'click' });
  assert.equal(row.classList.contains('expanded'), true, 'the page handler opened it — exactly once');
  assert.equal(storeOpenFor(row), true, 'the store recorded "open"');

  row.querySelector('.msg-header').dispatchEvent({ type: 'click' });
  assert.equal(row.classList.contains('expanded'), false, 'and closed it on the next click');
  assert.equal(storeOpenFor(row), false, 'the store recorded "closed"');
});

