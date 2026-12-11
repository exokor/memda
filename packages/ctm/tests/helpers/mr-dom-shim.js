'use strict';
// Minimal DOM shim for message-renderer.js unit tests (same approach as tests/stream-view-prime.test.js):
// just enough element/selector/template/HTML-fragment support for MR.createConversationTurn and the
// string renderers, without pulling in jsdom. `installDocument()` sets globalThis.document/window.

const _esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function makeElement(tag) {
  const children = [];
  const attrs = {};
  const listeners = {};
  const dataset = {};
  const style = { cssText: '' };
  let innerHtml = '';
  const htmlToText = (value) => String(value == null ? '' : value)
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
  const el = {
    nodeType: 1,
    tagName: tag,
    children,
    get childNodes() { return children; },
    parentNode: null,
    dataset,
    style,
    _textContent: '',
    get textContent() { return this._textContent || children.map(c => c.textContent || '').join(''); },
    set textContent(v) { this._textContent = String(v == null ? '' : v); innerHtml = ''; children.length = 0; },
    className: '',
    get classList() {
      return {
        contains(cls) { return String(el.className || '').split(/\s+/).includes(cls); },
        add(cls) {
          const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
          set.add(cls);
          el.className = Array.from(set).join(' ');
        },
        remove(cls) {
          el.className = String(el.className || '').split(/\s+/).filter(c => c && c !== cls).join(' ');
        },
        toggle(cls) {
          if (this.contains(cls)) { this.remove(cls); return false; }
          this.add(cls);
          return true;
        },
      };
    },
    title: '',
    get outerHTML() {
      const kebab = (k) => 'data-' + k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
      const parts = [];
      if (el.className) parts.push(' class="' + _esc(el.className) + '"');
      const seen = new Set(['class']);
      for (const [k, v] of Object.entries(attrs)) { seen.add(k); parts.push(' ' + k + '="' + _esc(v) + '"'); }
      for (const [k, v] of Object.entries(dataset)) { if (!seen.has(kebab(k))) parts.push(' ' + kebab(k) + '="' + _esc(v) + '"'); }
      const inner = innerHtml || (children.length ? children.map(c => (c.nodeType === 3 ? _esc(c.textContent) : c.outerHTML)).join('') : _esc(el._textContent));
      return '<' + tag + parts.join('') + '>' + inner + '</' + tag + '>';
    },
    get innerHTML() { return innerHtml; },
    set innerHTML(v) { innerHtml = String(v == null ? '' : v); this._textContent = htmlToText(innerHtml); children.length = 0; },
    scrollTop: 0,
    scrollHeight: 0,
    isConnected: true,
    get firstChild() { return children[0] || null; },
    get lastElementChild() { return children[children.length - 1] || null; },
    appendChild(c) {
      if (c.parentNode && c.parentNode !== el && typeof c.parentNode.removeChild === 'function') c.parentNode.removeChild(c);
      c.parentNode = el;
      if (!children.includes(c)) children.push(c);
      return c;
    },
    insertBefore(c, before) {
      if (c.parentNode && c.parentNode !== el && typeof c.parentNode.removeChild === 'function') c.parentNode.removeChild(c);
      c.parentNode = el;
      if (!before) {
        if (!children.includes(c)) children.push(c);
      } else {
        const i = children.indexOf(before);
        if (i >= 0 && !children.includes(c)) children.splice(i, 0, c);
        else if (!children.includes(c)) children.push(c);
      }
      return c;
    },
    removeChild(c) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); c.parentNode = null; return c; },
    remove() { if (el.parentNode) el.parentNode.removeChild(el); },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    addEventListener(type, listener) { (listeners[type] || (listeners[type] = [])).push(listener); },
    removeEventListener() {},
    dispatchEvent(event) {
      event.target = event.target || el;
      for (const listener of listeners[event.type] || []) listener(event);
      return true;
    },
    click() { el.dispatchEvent({ type: 'click', stopPropagation() {}, target: el }); },
    querySelector(sel) {
      const match = _selMatcher(sel);
      return match ? _findDescendant(el, match) : null;
    },
    querySelectorAll(sel) {
      const match = _selMatcher(sel);
      if (!match) return [];
      const out = [];
      const visit = (node) => {
        for (const child of node.children || []) {
          if (match(child)) out.push(child);
          visit(child);
        }
      };
      visit(el);
      return out;
    },
    closest(sel) {
      const mClass = String(sel || '').match(/^\.([A-Za-z0-9_-]+)$/);
      if (!mClass) return null;
      for (let node = el; node; node = node.parentNode) {
        if (String(node.className || '').split(/\s+/).includes(mClass[1])) return node;
      }
      return null;
    },
  };
  return el;
}
// Selector support for this shim: `.class`, `[attr]`, `[attr="v"]` and
// `[attr^="v"]` — everything the production code under test actually uses
// (index.html's `[data-turn-key^="setup:"]`, `[data-msg-idx]`).
function _selMatcher(sel) {
  const raw = String(sel || '').trim();
  const mClass = raw.match(/^\.([A-Za-z0-9_-]+)$/);
  if (mClass) return (c) => String(c.className || '').split(/\s+/).includes(mClass[1]);
  const mAttr = raw.match(/^\[([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:(\^?)=\s*"([^"]*)")?\]$/);
  if (mAttr) {
    const key = mAttr[1].replace(/^data-/, '').replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
    const isData = mAttr[1].indexOf('data-') === 0;
    const read = (c) => (isData ? (c.dataset || {})[key] : (c.getAttribute ? c.getAttribute(mAttr[1]) : null));
    if (mAttr[3] === undefined) return (c) => read(c) != null;
    if (mAttr[2] === '^') return (c) => String(read(c) == null ? '' : read(c)).startsWith(mAttr[3]);
    return (c) => read(c) === mAttr[3];
  }
  return null;
}

function _findDescendant(root, pred) {
  const stack = [...root.children];
  while (stack.length) {
    const n = stack.pop();
    if (pred(n)) return n;
    if (n.children) stack.push(...n.children);
  }
  return null;
}

// FIX round 1 item 7 (gap): MR._cardElFromHtml hydrates a trusted HTML
// string via `document.createElement('template').content.firstElementChild`.
// It is now exercised by createConversationTurn's body population, so this
// fake DOM needs a real (if minimal) HTML->node parser for <template> — our
// own card renderers only ever emit well-formed, non-self-closing-except-
// void-tag markup, so a small stack-based tokenizer covers every real call
// site without pulling in jsdom. (Same approach as tests/stream-view-prime.test.js.)
const _VOID_TAGS = new Set(['br', 'img', 'input', 'hr', 'meta', 'link', 'source']);
function _decodeHtmlEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}
function parseHtmlFragment(html) {
  const root = { children: [] };
  const stack = [{ el: root, tag: null }];
  const tagRe = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[a-zA-Z_:][-a-zA-Z0-9_:.]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = tagRe.exec(String(html || '')))) {
    if (m[0].indexOf('<!--') === 0) continue;
    if (m[5] !== undefined) {
      const text = _decodeHtmlEntities(m[5]);
      if (text) stack[stack.length - 1].el.children.push({ nodeType: 3, textContent: text, className: '' });
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrsStr = m[3] || '';
    const selfClose = m[4] === '/';
    if (closing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) { stack.length = i; break; }
      }
      continue;
    }
    const node = makeElement(tag);
    const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*("([^"]*)"|'([^']*)'|[^\s>]+))?/g;
    let am;
    while ((am = attrRe.exec(attrsStr))) {
      const name = am[1];
      const raw = am[3] !== undefined ? am[3] : am[4] !== undefined ? am[4] : (am[2] || '');
      const val = _decodeHtmlEntities(raw);
      if (name === 'class') node.className = val;
      else if (name.indexOf('data-') === 0) {
        const key = name.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
        node.dataset[key] = val;
      }
      node.setAttribute(name, val);
    }
    const parent = stack[stack.length - 1].el;
    parent.children.push(node);
    node.parentNode = parent === root ? null : parent;
    if (!selfClose && !_VOID_TAGS.has(tag)) stack.push({ el: node, tag });
  }
  return root.children;
}
function makeTemplateElement() {
  const el = makeElement('template');
  let frag = { nodeType: 11, children: [], get firstElementChild() { return this.children[0] || null; } };
  Object.defineProperty(el, 'innerHTML', {
    configurable: true,
    get() { return el._rawHtml || ''; },
    set(v) {
      el._rawHtml = String(v == null ? '' : v);
      frag = { nodeType: 11, children: parseHtmlFragment(el._rawHtml), get firstElementChild() { return this.children[0] || null; } };
    },
  });
  Object.defineProperty(el, 'content', { configurable: true, get() { return frag; } });
  return el;
}
function createElement(tag) {
  return String(tag || '').toLowerCase() === 'template' ? makeTemplateElement() : makeElement(tag);
}

const fakeDocument = {
  createElement,
};
function installDocument() {
  globalThis.document = fakeDocument;
  globalThis.window = { document: fakeDocument };
  if (typeof globalThis.DOMPurify === 'undefined') globalThis.DOMPurify = undefined;
}


// Review/Conversation parity (standing user rule: the two views render identically). For one Turn,
// compares the Review string renderer (MR.renderReviewTurn) with the Conversation DOM card
// (MR.createConversationTurn): visible text, the set of classes on every node, and the badge row.
function _collectClasses(node, out) {
  if (!node || node.nodeType === 3) return out;
  for (const cls of String(node.className || '').split(/\s+/)) if (cls) out.add(cls);
  if ((node.children || []).length) for (const child of node.children) _collectClasses(child, out);
  else if (node.innerHTML) for (const child of parseHtmlFragment(node.innerHTML)) _collectClasses(child, out);
  return out;
}
function _badgeText(node) {
  const meta = node.querySelector ? node.querySelector('.prompt-turn-meta') : null;
  return meta ? meta.textContent : '';
}
function reviewConvParity(MR, turn, ctx) {
  const dom = MR.createConversationTurn(turn, { expanded: false, ctx });
  const html = MR.renderReviewTurn(turn, { expanded: false, ctx });
  const [str] = parseHtmlFragment(html);
  return {
    html,
    domText: dom.textContent,
    strText: str.textContent,
    domClasses: [..._collectClasses(dom, new Set())].sort(),
    strClasses: [..._collectClasses(str, new Set())].sort(),
    domBadges: _badgeText(dom),
    strBadges: _badgeText(str),
  };
}

module.exports = { makeElement, parseHtmlFragment, installDocument, createElement, reviewConvParity };
