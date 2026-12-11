// @test-inputs: ../../../public/css/app.css
'use strict';
const S = require('../state');



// ── Minimal DOM + fetch shim so stream-view.js can run under Node ────
// We don't pull in jsdom because CTM's other tests are pure Node. The
// functions we need only use: createElement, querySelector, textContent,
// appendChild, replaceWith, remove, dataset, style, scroll props, CSS.escape.

function makeElement(tag) {
  const children = [];
  const attrs = {};
  const listeners = {};
  const dataset = {};
  const style = { cssText: '' };
  let innerHtml = '';
  const htmlToText = (value) => String(value == null ? '' : value)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|pre|tr)>/gi, '\n')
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
    get innerHTML() { return innerHtml; },
    set innerHTML(v) { innerHtml = String(v == null ? '' : v); this._textContent = htmlToText(innerHtml); children.length = 0; },
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    isConnected: true,
    get firstChild() { return children[0]; },
    get lastElementChild() { return children[children.length - 1] || null; },
    appendChild(c) {
      if (c.parentNode && c.parentNode !== el && typeof c.parentNode.removeChild === 'function') c.parentNode.removeChild(c);
      c.parentNode = el;
      if (!children.includes(c)) children.push(c);
      el.scrollHeight += 20;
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
      el.scrollHeight += 20;
      return c;
    },
    // BackgroundWork.syncTooltip (public/js/background-work.js) needs these real-DOM surfaces.
    get ownerDocument() { return globalThis.document; },
    get firstElementChild() { return children[0] || null; },
    append(...nodes) { for (const n of nodes) el.appendChild(n); },
    before(n) { if (el.parentNode) el.parentNode.insertBefore(n, el); },
    removeChild(c) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); c.parentNode = null; return c; },
    replaceWith(n) {
      const parent = el.parentNode;
      if (!parent) return;
      const i = parent.children.indexOf(el);
      if (i >= 0) { parent.children[i] = n; n.parentNode = parent; }
      el.parentNode = null;
    },
    remove() { if (el.parentNode) el.parentNode.removeChild(el); },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k] || null; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 }; },
    addEventListener(type, listener) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(listener);
    },
    removeEventListener(type, listener) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((candidate) => candidate !== listener);
    },
    dispatchEvent(event) {
      event.target = event.target || el;
      event.currentTarget = el;
      for (const listener of listeners[event.type] || []) listener.call(el, event);
      return !event.defaultPrevented;
    },
    click() {
      const event = {
        type: 'click', target: el, currentTarget: el, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
      };
      el.dispatchEvent(event);
      if (typeof el.onclick === 'function') el.onclick(event);
    },
    querySelector(sel) {
      // Only supports our two usages: `[data-parent-uuid="…"]` and
      // `.conversation-view[data-session-id="…"]`.
      if (sel === ':scope > .conversation-older-failed-banner') {
        return children.find(c => c.className === 'conversation-older-failed-banner') || null;
      }
      if (sel === ':scope > .conversation-syncing-chip') {
        return children.find(c => String(c.className || '').split(/\s+/).includes('conversation-syncing-chip')) || null;
      }
      if (sel === ':scope > .conversation-history-banner') {
        return children.find(c => String(c.className || '').split(/\s+/).includes('conversation-history-banner')) || null;
      }
      if (sel === ':scope > .conversation-older-failed-retry') {
        return children.find(c => String(c.className || '').split(/\s+/).includes('conversation-older-failed-retry')) || null;
      }
      const mUuid = sel.match(/\[data-parent-uuid="([^"]+)"\]/);
      if (mUuid) return _findDescendant(el, c => c.dataset.parentUuid === mUuid[1]);
      const mMessageId = sel.match(/\[data-message-id="([^"]+)"\]/);
      if (mMessageId) return _findDescendant(el, c => c.dataset.messageId === mMessageId[1]);
      const mSid = sel.match(/\.conversation-view\[data-session-id="([^"]+)"\]/);
      if (mSid) return _findDescendant(el, c => c.classList?.contains('conversation-view')
        && c.dataset.sessionId === mSid[1]);
      const mAttr = sel.match(/^\[data-([a-z-]+)\]$/);
      if (mAttr) {
        const key = mAttr[1].replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return _findDescendant(el, c => c.dataset && c.dataset[key] !== undefined);
      }
      const mClass = sel.match(/^\.([A-Za-z0-9_-]+)$/);
      if (mClass) return _findDescendant(el, c => String(c.className || '').split(/\s+/).includes(mClass[1]));
      return null;
    },
    querySelectorAll(sel) {
      const mMessageId = sel.match(/\[data-message-id="([^"]+)"\]/);
      if (mMessageId) {
        const matches = [];
        const visit = node => {
          for (const child of node.children || []) {
            if (child.dataset?.messageId === mMessageId[1]) matches.push(child);
            visit(child);
          }
        };
        visit(el);
        return matches;
      }
      const one = el.querySelector(sel);
      return one ? [one] : [];
    },
    closest(sel) {
      const mClass = String(sel || '').match(/^\.([A-Za-z0-9_-]+)$/);
      if (!mClass) return null;
      for (let node = el; node; node = node.parentNode) {
        if (String(node.className || '').split(/\s+/).includes(mClass[1])) return node;
      }
      return null;
    },
    onclick: null,
  };
  return el;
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
    if (!selfClose && !S._VOID_TAGS.has(tag)) stack.push({ el: node, tag });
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
// The rendered row that a legacy `parentUuid` identified: the real `[data-parent-uuid]` node when
// the DOM has one (the direct-populate paths), else the container itself when the converted v4 turn
// text is on screen (v4 turns carry stable keys, not parentUuids).
function rowByParent(root, uuid) {
  const direct = root.querySelector(`[data-parent-uuid="${uuid}"]`);
  if (direct) return direct;
  const text = S.legacyParentText.get(uuid);
  return text && String(root.textContent || '').includes(text) ? root : null;
}

function legacyMessagesToTurns(messages) {
  const turns = [];
  let current = null;
  // A user row is a human prompt unless it is only a system tag (the server classifies those as
  // context notes, not prompts).
  const onlySystemTags = (m) => !String(m.text ?? m.content ?? '').replace(/<([a-z][a-z0-9]*(?:-[a-z0-9]+)+)[^>]*>[\s\S]*?<\/\1>/gi, '').trim();
  const isPrompt = (m) => m && (m.kind === 'user_prompt' ? (m.provenance || 'human') === 'human' : (!m.kind && m.role === 'user' && !onlySystemTags(m)));
  const at = (m) => { const t = Date.parse(m.timestamp || ''); return Number.isFinite(t) ? t : 1000 + turns.length; };
  const open = (m, prompt) => {
    // A row's historyIndex is its position in the whole session; use it as the turn ordinal so pages
    // built from different slices of one fake session do not collide.
    const ordinal = Number.isInteger(m.historyIndex) ? m.historyIndex : turns.length;
    const key = String(ordinal).padStart(5, '0');
    current = {
      turnId: (m.turnId && m.turnId !== 'setup') ? m.turnId : `t${key}`, ordinal,
      // Rows before the session's first prompt are its setup turn.
      kind: (m.turnId === 'setup' || (!prompt && turns.length === 0)) ? 'setup' : 'human',
      firstPositionKey: `${key}|${m.id || ordinal}`,
      cursor: `${key}|${m.id || ordinal}|${(m.turnId && m.turnId !== 'setup') ? m.turnId : `t${key}`}|2`, startedAtMs: at(m), endedAtMs: at(m), rowCount: 0, byteCount: 0,
      ...(prompt ? { prompt: { stableKey: String(m.id || `p${ordinal}`), text: String(m.text ?? m.content ?? ''), createdAtMs: at(m), provenance: 'human' } } : {}),
      entries: [],
    };
    turns.push(current);
  };
  for (const m of messages || []) {
    if (!m || typeof m !== 'object') continue;
    // v4 rows carry no parentUuid; remember which legacy identity said which text so a case that
    // asks "is row X rendered" (rowByParent) can still answer it.
    if (m.parentUuid) S.legacyParentText.set(String(m.parentUuid), String(m.text ?? m.content ?? ''));
    if (isPrompt(m)) { open(m, true); continue; }
    if (!current || (m.turnId === 'setup' && current.kind !== 'setup')) open(m, false);
    const text = String(m.text ?? m.content ?? '');
    current.rowCount += 1;
    current.endedAtMs = at(m);
    const kind = m.kind || (m.role === 'assistant' ? 'assistant_final' : 'context_note');
    const key = String(m.id || `${current.turnId}:${current.entries.length}`);
    const last = current.entries[current.entries.length - 1];
    if (kind === 'assistant_final' || kind === 'assistant_progress') {
      if (last && last.kind === 'answer') { last.stableKeys.push(key); last.text = `${last.text}\n\n${text}`; } else {
        current.entries.push({ kind: 'answer', stableKeys: [key], text, createdAtMs: at(m), final: true, hiddenReasoningCount: 0 });
      }
    } else if (kind === 'reasoning_hidden') {
      if (last && last.kind === 'answer') last.hiddenReasoningCount += 1;
    } else {
      current.entries.push({ kind, stableKey: key, text, createdAtMs: at(m), ...(kind === 'context_note' ? { provenance: m.provenance || '' } : {}) });
    }
  }
  return turns;
}

function toV4Body(body) {
  if (!body || (typeof body === 'object' && !Array.isArray(body) && Number(body.contractVersion) === 4)) return body;
  if (!Array.isArray(body) && body.result && body.result.transient === true) return body;
  const isEnvelope = Array.isArray(body) || Array.isArray(body.messages) || Array.isArray(body.records);
  if (!isEnvelope) return body;
  const messages = Array.isArray(body) ? body : (body.records || body.messages || []);
  const hasOlder = !Array.isArray(body) && (body.has_more === true || body.page?.hasOlder === true || body.coverage?.hasOlder === true);
  const syncing = !Array.isArray(body) && (body.catchingUp === true || body.partial === true || body.result?.status === 'syncing');
  const turns = legacyMessagesToTurns(messages);
  const rowHwm = !Array.isArray(body) && body.rowHwm ? { maxRowId: body.rowHwm.maxRowId ?? 0, indexSpace: 'global-item-id' } : undefined;
  return {
    contractVersion: 4, status: syncing ? 'syncing' : 'ready', generation: '2', turns, hasOlder, hasNewer: false,
    ...(hasOlder ? { olderCursor: `${turns[0] ? turns[0].firstPositionKey : '00000|x'}|${turns[0] ? turns[0].turnId : 'x'}|2` } : {}),
    turnCount: turns.length, ...(rowHwm ? { rowHwm } : {}),
    ...(body.readiness ? { readiness: body.readiness } : {}),
  };
}

async function prepareRealRootLease(socket, ownerSessionId) {
  const auth = () => ({ authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
    principal: { kind: 'owner' }, ownerSessionId, ownerGeneration: 8 });
  const scope = S.PrivateStateScope.createPrivateStateScope({
    fetch: async url => {
      if (url === '/api/auth/identity') return { ok: true, status: 200,
        json: async () => ({
          ok: true, auth: auth(),
          manifest: { ok: true, instanceId: 'stream-test-instance', identity: { instanceId: 'stream-test-instance' } },
        }) };
      throw new Error('unexpected private-scope fetch');
    },
    location: { origin: 'https://stream-test.example' }, crypto: S.webcrypto, storage: {
      getItem: () => null, setItem() {}, removeItem() {},
    },
  });
  const runtime = S.RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: globalThis.window,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => async () => null },
    scopeApi: { createPrivateStateScope: () => scope },
  });
  const lease = await runtime.prepare();
  globalThis.state = { ws: socket, sessions: new Map() };
  globalThis.window._ws = socket;
  globalThis.window.CTMRootPrivateAccess = Object.freeze({
    capture: () => runtime.capture(),
    isCurrent: candidate => runtime.isCurrent(candidate),
    registerDisposer: (candidate, dispose) => runtime.registerDisposer(candidate, dispose),
  });
  return { runtime, lease };
}

function mkContainer(sessionId) {
  const c = makeElement('div');
  c.className = 'conversation-view';
  c.dataset.sessionId = sessionId;
  S.fakeDocument.body.appendChild(c);
  return c;
}

function countByRole(container, label) {
  let n = 0;
  const walk = (row) => {
    const cls = row.className || '';
    if (label === 'assistant' && cls.indexOf('conv-tool-group') >= 0) {
      n++;
      return;
    }
    const header = row.children && row.children[0];
    if (header) {
      const roleSpan = (header.children || []).find(c => c.className === 'msg-role');
      if (roleSpan) {
        const t = roleSpan.textContent || '';
        if (label === 'user' && t === 'You') n++;
        else if (label === 'assistant' && t.startsWith('Assistant')) n++;
      }
    }
    for (const child of row.children || []) walk(child);
  };
  for (const row of container.children) walk(row);
  return n;
}

// `.conversation-chrome` is a SIBLING above `.conversation-view`. Surface
// lookups in these tests span both, the way a user sees one panel.
function conversationChrome(root) {
  return root?._ctmConversationChrome || null;
}

function surfaceText(root) {
  return String(root?.textContent || '') + String(conversationChrome(root)?.textContent || '');
}

function findByClass(root, cls) {
  const pred = c => String(c.className || '').split(/\s+/).includes(cls);
  return _findDescendant(root, pred)
    || (conversationChrome(root) ? _findDescendant(conversationChrome(root), pred) : null);
}

function findAllByClass(root, cls) {
  const out = [];
  const walk = (node) => {
    if (!node) return;
    if (String(node.className || '').split(/\s+/).includes(cls)) out.push(node);
    for (const child of node.children || []) walk(child);
  };
  walk(root);
  return out;
}

async function waitFor(predicate, limit = 50) {
  for (let i = 0; i < limit; i++) {
    if (predicate()) return true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return !!predicate();
}

// A live row reaches the DOM through the window projection (queued microtasks and render yields),
// no longer synchronously: let every queued projection commit.
async function settleProjection(sessionId) {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    if (!S.SV._streamState._pendingConversationWindows.has(sessionId)) break;
  }
  await new Promise((resolve) => setImmediate(resolve));
}

function browserToolResultText(name = 'dev-after-sprint1-tool-preview.png') {
  return `### Result
- [Screenshot of viewport](./${name})
### Ran Playwright code
\`\`\`js
await page.screenshot({
  fullPage: false,
  path: './${name}',
  scale: 'css',
  type: 'png'
});
\`\`\``;
}

function resetState() {
  // Reset shared _streamState + DOM between tests.
  const registry = S.SV._streamState._conversationControllers;
  for (const controller of registry?.diagnostics?.().controllers || []) {
    registry.dispose(controller.sessionId, 'test-reset');
  }
  S.SV._streamState._primed.clear();
  if (S.SV._streamState._primedTarget) S.SV._streamState._primedTarget.clear();
  S.SV._streamState._priming.clear();
  if (S.SV._streamState._primingTarget) S.SV._streamState._primingTarget.clear();
  if (S.SV._streamState._primeToken) S.SV._streamState._primeToken.clear();
  if (S.SV._streamState._pendingConversationWindows) S.SV._streamState._pendingConversationWindows.clear();
  S.SV._streamState._pendingEvents.clear();
  S.SV._streamState._parentUuidSeen.clear();
  S.legacyParentText.clear();
  if (S.SV._streamState.tooltipTimer) clearTimeout(S.SV._streamState.tooltipTimer);
  if (S.SV._streamState.tooltipRefreshTimer) clearTimeout(S.SV._streamState.tooltipRefreshTimer);
  if (S.SV._streamState.tooltipRefreshDebounceTimer) clearTimeout(S.SV._streamState.tooltipRefreshDebounceTimer);
  S.SV._streamState.tooltipEl = null;
  S.SV._streamState.tooltipTimer = null;
  S.SV._streamState.tooltipAnchorEl = null;
  S.SV._streamState.tooltipRefreshTimer = null;
  S.SV._streamState.tooltipRefreshDebounceTimer = null;
  S.SV._streamState._tooltipActiveSessionId = null;
  S.SV._streamState._tooltipPendingSessionId = null;
  S.SV._streamState._tooltipReqId = 0;
  S.fakeDocument.body.children.length = 0;
  delete globalThis.state;
  delete globalThis.getSessionStatus;
  delete globalThis.scheduleStandupRefresh;
  delete globalThis.window._ws;
  delete globalThis.window.CTMRootPrivateAccess;
  globalThis.allRecentSessions = [];
  S._fetchImpl = () => Promise.reject(new Error('no fetch handler'));
  S.fakeDocument.hidden = false;
  S.fakeDocument.visibilityState = 'visible';
}

function mkSessionRow(sessionId) {
  const row = makeElement('div');
  row.className = 'session-item active running';
  row.dataset.sessionId = sessionId;
  const dot = makeElement('span');
  dot.className = 'dot';
  const label = makeElement('span');
  label.className = 'label';
  const status = makeElement('span');
  status.className = 'status-tag running';
  row.appendChild(dot);
  row.appendChild(label);
  row.appendChild(status);
  return { row, dot, label, status };
}

function withFakeTooltipTimers(fn) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const scheduled = [];
  const cleared = [];
  globalThis.setTimeout = (cb, ms) => {
    const token = { cb, ms, id: scheduled.length + 1 };
    scheduled.push(token);
    return token;
  };
  globalThis.clearTimeout = (token) => { cleared.push(token); };
  try {
    return fn({ scheduled, cleared });
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
}
exports.makeElement = makeElement;
exports._findDescendant = _findDescendant;
exports._decodeHtmlEntities = _decodeHtmlEntities;
exports.parseHtmlFragment = parseHtmlFragment;
exports.makeTemplateElement = makeTemplateElement;
exports.createElement = createElement;
exports.rowByParent = rowByParent;
exports.legacyMessagesToTurns = legacyMessagesToTurns;
exports.toV4Body = toV4Body;
exports.prepareRealRootLease = prepareRealRootLease;
exports.mkContainer = mkContainer;
exports.countByRole = countByRole;
exports.conversationChrome = conversationChrome;
exports.surfaceText = surfaceText;
exports.findByClass = findByClass;
exports.findAllByClass = findAllByClass;
exports.waitFor = waitFor;
exports.settleProjection = settleProjection;
exports.browserToolResultText = browserToolResultText;
exports.resetState = resetState;
exports.mkSessionRow = mkSessionRow;
exports.withFakeTooltipTimers = withFakeTooltipTimers;
