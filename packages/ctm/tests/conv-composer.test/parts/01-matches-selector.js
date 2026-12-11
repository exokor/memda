// @test-inputs: ../../../public/js/terminal/conv-composer.js ../../../public/js/terminal/conv-only-session.js ../../../public/js/agent-ui-primitives.js ../../../public/js/core/client-platform.js ../../../public/js/send-refusal-copy.js ../../../public/js/session-phase.js ../../../public/js/stream-view.js ../../../public/index.html ../../../public/css/app.css ../../../public/m/app.js ../../../public/m/command-outcome-policy.js ../../../public/m/principal-access.js ../../../public/m/delivery-status-copy.js
'use strict';
const S = require('../state');
const assert = require('node:assert/strict');



// ============================================================================
// The DOM the primitive and the module share. Only what createComposer + the module's queries use.
// ============================================================================
function matchesSelector(node, selector) {
  let sel = String(selector || '').trim();
  if (sel.startsWith(':scope > ')) sel = sel.slice(':scope > '.length).trim();
  if (!sel.includes('.')) return false;
  const want = sel.split('.').filter(Boolean);
  const own = String(node.className || '').split(/\s+/).filter(Boolean);
  return want.every((name) => own.includes(name));
}

function descendants(node, out) {
  const acc = out || [];
  for (const child of node.children || []) { acc.push(child); descendants(child, acc); }
  return acc;
}

function queryFrom(node, selector) {
  const sel = String(selector || '');
  const pool = sel.startsWith(':scope > ') ? (node.children || []) : descendants(node);
  return pool.find((child) => matchesSelector(child, sel)) || null;
}

function createDom() {
  function node(tag) {
    const element = {
      tagName: String(tag || 'div').toUpperCase(),
      ownerDocument: null, children: [], _listeners: {}, _attrs: {},
      className: '', textContent: '', type: '', title: '', hidden: false, disabled: false,
      value: '', rows: 0, placeholder: '', accept: '', multiple: false,
      dataset: {}, files: [], style: {}, parentNode: null, focused: false,
      // The textarea selection surface the composer's caret logic reads and writes.
      selectionStart: 0, selectionEnd: 0,
      setSelectionRange(start, end) {
        this.selectionStart = Number(start);
        this.selectionEnd = Number(end);
      },
      setRangeText(replacement, start, end) {
        const text = String(this.value == null ? '' : this.value);
        const from = start === undefined ? this.selectionStart : Number(start);
        const to = end === undefined ? this.selectionEnd : Number(end);
        const insert = String(replacement);
        this.value = text.slice(0, from) + insert + text.slice(to);
        this.selectionStart = from + insert.length;
        this.selectionEnd = this.selectionStart;
      },
      setAttribute(name, value) {
        this._attrs[String(name)] = String(value);
        if (String(name) === 'aria-label') this.title = String(value);
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this._attrs, String(name)) ? this._attrs[String(name)] : null;
      },
      // Real DOM semantics: appending/inserting a node already in this parent MOVES it (it is never
      // duplicated). renderOutboxRows re-inserts the rows host on every render, so the shim must
      // detach an existing occurrence first — otherwise the container accumulates one host per render.
      appendChild(child) {
        const prior = this.children.indexOf(child);
        if (prior >= 0) this.children.splice(prior, 1);
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        const prior = this.children.indexOf(child);
        if (prior >= 0) this.children.splice(prior, 1);
        child.parentNode = this;
        const at = this.children.indexOf(ref);
        if (at < 0) this.children.push(child); else this.children.splice(at, 0, child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        const at = this.parentNode.children.indexOf(this);
        if (at >= 0) this.parentNode.children.splice(at, 1);
        this.parentNode = null;
      },
      focus() { this.focused = true; },
      click() { (this._listeners.click || []).forEach((fn) => fn({ preventDefault() {} })); },
      querySelector(selector) { return queryFrom(this, selector); },
      querySelectorAll(selector) {
        const direct = String(selector).startsWith(':scope > ');
        return (direct ? this.children : descendants(this)).filter((child) => matchesSelector(child, selector));
      },
      addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); },
      removeEventListener(type, fn) {
        this._listeners[type] = (this._listeners[type] || []).filter((candidate) => candidate !== fn);
      },
    };
    element.classList = {
      add: (name) => { if (!element.classList.contains(name)) element.className = (element.className + ' ' + name).trim(); },
      remove: (name) => { element.className = element.className.split(/\s+/).filter((x) => x && x !== name).join(' '); },
      contains: (name) => element.className.split(/\s+/).includes(name),
      toggle: (name) => { if (element.classList.contains(name)) element.classList.remove(name); else element.classList.add(name); },
    };
    // Real DOM semantics: assigning textContent REPLACES the children. renderOutboxRows relies on
    // `host.textContent = ''` to clear the rows between renders.
    let text = '';
    Object.defineProperty(element, 'textContent', {
      get: () => text,
      set: (value) => {
        text = value == null ? '' : String(value);
        element.children.forEach((child) => { child.parentNode = null; });
        element.children.length = 0;
      },
      enumerable: true,
      configurable: true,
    });
    return element;
  }
  const document = { createElement: (tag) => node(tag) };
  const original = document.createElement;
  document.createElement = (tag) => { const element = original(tag); element.ownerDocument = document; return element; };
  return document;
}

// A Map-backed window.localStorage: the composer draft AND the durable outbox both read it.
function memoryStorage() {
  const store = new Map();
  return {
    store,
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { store.delete(key); },
    key: (index) => Array.from(store.keys())[index] === undefined ? null : Array.from(store.keys())[index],
    get length() { return store.size; },
  };
}

function setup(options) {
  const opts = options || {};
  S.capsById.clear();
  S.toasts.length = 0;
  S.submittedPrompts = [];
  S.documentShim = createDom();
  global.document = S.documentShim;
  global.state.token = 'test-token';
  global.state.sessions = new Map();
  delete global.send;
  delete global._conversationSessionIsRunning;
  delete global.SessionPhase;
  delete global.setSessionView;
  delete global.isUserEditableFocusElement;
  delete global.ResizeObserver;
  delete global._clientAgentTypeForSession;
  delete global._conversationScrollNearBottom;
  global.CTMSendRefusalCopy = S.sendRefusalCopy;
  delete global._promptSubmissionSessionType;
  delete window._ctmSessionOwnedElsewhere;
  delete window.SessionImageMaterialize;
  delete window.CTMImage;
  delete window.CTMUploader;
  delete window.fetch;
  // The durable outbox + the generic drain, installed as the browser globals the composer reads.
  const storage = opts.storage || memoryStorage();
  global.localStorage = storage;
  global.CTMPromptOutboxFactory = S.PromptOutboxFactory;
  window.CTMPromptOutboxDrain = S.PromptOutboxDrain;
  window.CTMPromptOutbox = S.PromptOutboxFactory.createPromptOutbox({
    storage,
    keyPrefix: 'ctm.promptOutbox.',
    isCurrent: () => true,
    ...(opts.outbox || {}),
  });
  S.PromptOutboxDrain.dispose();
  window.submitPrompt = (id, text, submitOptions) => {
    S.submittedPrompts.push({ id, text, options: submitOptions });
    return Promise.resolve(opts.answer === undefined ? { ok: true, status: 'sent' } : opts.answer);
  };
  return {
    document: S.documentShim,
    container: () => S.documentShim.createElement('div'),
    outbox: window.CTMPromptOutbox,
    storage,
  };
}

/** The durable rows the outbox holds for a session (tests read what the page persisted). */
function outboxRows(sessionId) {
  return window.CTMPromptOutbox.list(sessionId);
}

/** Enter on the real textarea handler createComposer bound. */
function pressEnter(composer) {
  const handler = (composer.input._listeners.keydown || [])[0];
  assert.equal(typeof handler, 'function', 'the primitive bound its own keydown handler');
  let prevented = 0;
  handler({ key: 'Enter', shiftKey: false, preventDefault() { prevented += 1; } });
  assert.equal(prevented, 1, 'a submitted Enter suppresses the newline');
}

/**
 * Send one keydown through the primitive's real handler and report whether it was preventDefault-ed
 * . `event` carries the modifier /
 * IME fields the case needs.
 */
function pressKey(composer, event) {
  const handler = (composer.input._listeners.keydown || [])[0];
  assert.equal(typeof handler, 'function', 'the primitive bound its own keydown handler');
  let prevented = 0;
  const dispatched = Object.assign({
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; prevented += 1; },
  }, event);
  handler(dispatched);
  return prevented;
}

/** Put the caret (a collapsed one unless `end` is given) in the textarea before an edit. */
function setCaret(composer, start, end) {
  composer.input.setSelectionRange(start, end === undefined ? start : end);
}

/** Dispatch a real `input` event through the primitive's own listener, carrying the edit's inputType. */
function inputEvent(composer, inputType) {
  const handlers = composer.input._listeners.input || [];
  assert.ok(handlers.length, 'the primitive bound an input handler to the textarea');
  handlers.forEach((fn) => fn({ inputType }));
}

/** Type a whole value the way a keystroke would: set the text, leave the caret at the end, fire input. */
function typeInto(composer, value, inputType) {
  composer.input.value = value;
  setCaret(composer, value.length);
  inputEvent(composer, inputType || 'insertText');
}

/** Let the module's promise chains run to completion (they only await microtasks + the stubbed fetch). */
async function settle(rounds) {
  for (let i = 0; i < (rounds || 8); i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function attachButton(composer) {
  return composer.attachButton;
}

/** The primitive's own paste handler, as createComposer bound it to the textarea. */
function pasteHandler(composer) {
  return (composer.input._listeners.paste || [])[0];
}

/**
 * Send a paste through the primitive's real handler and report whether it was preventDefault-ed.
 * `event.clipboardData` is the shape the handler reads (items[].getAsFile() / files).
 */
function pasteInto(composer, clipboardData) {
  const handler = pasteHandler(composer);
  assert.equal(typeof handler, 'function', 'the primitive bound a paste handler to the textarea');
  let prevented = 0;
  handler({ clipboardData, preventDefault() { prevented += 1; } });
  return prevented;
}

/** A paste carrying one image file (the item arm the handler reads first). */
function imagePaste(files) {
  return { items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })), files: [] };
}

// ============================================================================
// The moved attach/upload helpers.
// ============================================================================
function stubUploader() {
  const uploads = [];
  const posts = [];
  window.CTMImage = { normalizeForProvider: async (file, opts) => ({ blob: file, filename: opts.filename, mimeType: 'image/png' }) };
  window.CTMUploader = {
    upload: async (request) => {
      uploads.push(request);
      return { id: 'img-' + uploads.length, filename: 'conv-image-' + uploads.length + '.png', path: '/data/images/conv-image-' + uploads.length + '.png' };
    },
  };
  window.fetch = async (url, init) => { posts.push({ url, init }); return { ok: true, json: async () => ({ ok: true }) }; };
  return { uploads, posts };
}

// ============================================================================
// The real phone formatter, lifted from public/m/app.js the way
// tests/terminal-draft-auth.01.test.js lifts it (that file owns the same harness for its own
// assertions; this one only needs the three refusal branches).
// ============================================================================
function phoneSendErrorFormatter() {
  const { extractFunctionSource } = require('../../helpers/source-slice');
  const source = S.readFileSync(S.__require.resolve('../public/m/app'), 'utf8');
  const { TRANSIENT_AUTH_RETRY_CODES } = S.phonePrincipalAccess;
  const context = {
    window: {
      CTMMobileCommandOutcomePolicy: S.phoneCommandOutcomePolicy,
      CTMSendRefusalCopy: S.sendRefusalCopy,
    },
    TRANSIENT_AUTH_RETRY_CODES,
    MOBILE_TRANSIENT_AUTH_ACTION_MESSAGE: 'CTM is reconnecting this phone. Keep this page open, then try again after it shows Live.',
    state: { activeSession: { id: 's-1' } },
    computerLabel: () => 'this computer',
    deliveryCopy: (stage, target, opts) => S.phoneDeliveryStatusCopy.line(stage, target, opts),
    deliveryTarget: () => ({ box: '', hub: '', local: true }),
  };
  context.HTTP_STATUS_FALLBACK_RE = new Function(`return (${source.match(/const HTTP_STATUS_FALLBACK_RE = (\/.+\/[a-z]*);/)[1]});`)();
  const extract = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`)(context);
  for (const name of ['responseErrorCode', 'normalizedAuthErrorCode', 'responseAuthErrorCode', 'responseErrorMessage', 'approvalOutcomeMessage', 'remoteErrorRequiresActivation', 'remoteSendErrorMessage']) {
    context[name] = extract(name);
  }
  return context;
}
exports.matchesSelector = matchesSelector;
exports.descendants = descendants;
exports.queryFrom = queryFrom;
exports.createDom = createDom;
exports.memoryStorage = memoryStorage;
exports.setup = setup;
exports.outboxRows = outboxRows;
exports.pressEnter = pressEnter;
exports.pressKey = pressKey;
exports.setCaret = setCaret;
exports.inputEvent = inputEvent;
exports.typeInto = typeInto;
exports.settle = settle;
exports.attachButton = attachButton;
exports.pasteHandler = pasteHandler;
exports.pasteInto = pasteInto;
exports.imagePaste = imagePaste;
exports.stubUploader = stubUploader;
exports.phoneSendErrorFormatter = phoneSendErrorFormatter;
