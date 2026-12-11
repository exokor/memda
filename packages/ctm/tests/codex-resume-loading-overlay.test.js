'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
// DOM-level test for the Codex resume-loading overlay content (action buttons).
// _renderCodexResumeLoadingOverlay fills an existing overlay with size-adaptive text and two
// wired buttons ("Start a fresh session here" / "Reload render"). Verifies the buttons are built
// once (idempotent across the 2s tick), the text adapts to size, and the click handlers fire the
// right escape hatches. Uses a minimal DOM stub — no browser needed.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const HTML_PATH = path.join(__dirname, '..', 'public', 'index.html');
const html = readDashboardClientSource(path.join(__dirname, '..'));


// Minimal DOM element. querySelector matches a single ".class" selector by walking descendants.
function makeEl(tag) {
  return {
    tagName: tag, className: '', textContent: '', children: [], onclick: null,
    appendChild(c) { this.children.push(c); return c; },
    querySelector(sel) {
      const cls = sel.replace(/^\./, '');
      const walk = (node) => {
        for (const ch of node.children) {
          if (String(ch.className || '').split(/\s+/).includes(cls)) return ch;
          const deep = walk(ch);
          if (deep) return deep;
        }
        return null;
      };
      return walk(this);
    },
  };
}

function loadRenderer(stubs) {
  const ctx = Object.assign({
    window: { ResumeState: { STATES: { SPAWNING: 'spawning' } } },
    document: { createElement: (tag) => makeEl(tag) },
    CODEX_LARGE_RESUME_LOADING_BYTES: 2 * 1024 * 1024 * 1024,
    Date: { now: () => 5000 },
    Math,
    Number,
    showNewSessionModal() {},
    _selectAgentCard() {},
    _presentationStore: { getSessionState: () => ({ lifecycle: 'loading' }) },
    _requestKeyframe() {},
    _sendTerminalRestoreRequest() {},
    _clientAgentTypeForSession: () => 'codex',
    _clientAgentCaps: (type) => ({ label: type === 'claude' ? 'Claude' : 'Codex' }),
    _resumeStateForSession: () => ({ state: 'slow', showSlowProgress: true }),
    _renderResumeOptionStrip() {},
    _resumeTerminalFirstEnabled: () => false,
    _renderPendingResumeInputHint() {},
    _renderResumeSkeletonPreview() {},
    toast() {},
  }, stubs || {});
  vm.runInNewContext(
    extractFunctionSource(html, '_resumeProgressLine', { kind: 'function' , sourcePath: HTML_PATH }).text + '\n'
    + extractFunctionSource(html, '_resumeHistoryModeLabel', { kind: 'function' , sourcePath: HTML_PATH }).text + '\n'
    + extractFunctionSource(html, '_resumeParenWithHistory', { kind: 'function' , sourcePath: HTML_PATH }).text + '\n'
    + extractFunctionSource(html, '_resumeLoadingText', { kind: 'function' , sourcePath: HTML_PATH }).text + '\n'
    + extractFunctionSource(html, '_resumeClientSessionId', { kind: 'function' , sourcePath: HTML_PATH }).text + '\n'
    + extractFunctionSource(html, '_startFreshSessionForResumeLoading', { kind: 'function' , sourcePath: HTML_PATH }).text + '\n'
    + extractFunctionSource(html, '_reloadCodexResumeRender', { kind: 'function' , sourcePath: HTML_PATH }).text + '\n'
    + extractFunctionSource(html, '_renderResumeLoadingOverlay', { kind: 'function' , sourcePath: HTML_PATH }).text + '\n'
    + 'this._render = _renderResumeLoadingOverlay;',
    ctx,
  );
  return ctx;
}

function sessionWithOverlay(extra) {
  const overlay = makeEl('div'); overlay.className = 'snapshot-loading-overlay';
  const span = makeEl('span'); span.className = 'snapshot-loading-text';
  overlay.appendChild(span);
  const container = makeEl('div'); container.appendChild(overlay);
  return Object.assign({ _id: 'sess1234', container, _resumeLoadStartedAt: 1000 }, extra || {});
}

test('renders large-session copy + two buttons into the overlay', () => {
  const ctx = loadRenderer();
  const s = sessionWithOverlay({ fileSize: 10.8 * 1024 * 1024 * 1024 });
  assert.strictEqual(ctx._render(s), true);
  const overlay = s.container.querySelector('.snapshot-loading-overlay');
  assert.match(overlay.querySelector('.snapshot-loading-text').textContent, /^Synchronizing session…/);
  assert.match(overlay.querySelector('.snapshot-loading-text').textContent, /loading this large session \(10\.8 GB\)/);
  const actions = overlay.querySelector('.snapshot-loading-actions');
  assert.ok(actions, 'actions row present');
  assert.strictEqual(actions.children.length, 2);
  assert.strictEqual(actions.children[0].textContent, 'Start a fresh session here');
  assert.strictEqual(actions.children[1].textContent, 'Reload render');
});

test('large-session copy names the history mode alongside size, sourced from resume.historyMode', () => {
  const ctx = loadRenderer();
  const s = sessionWithOverlay({
    fileSize: 2.2 * 1024 * 1024 * 1024,
    resume: { historyMode: 'legacy' },
  });
  const text = ctx._render(s) && s.container.querySelector('.snapshot-loading-text').textContent;
  assert.match(text, /loading this large session \(2\.2 GB, legacy history\)/);
  // Must not claim size alone explains the wait (line/turn count is the real
  // predictor, r=0.96 vs r=0.70 for byte size) — and must not invent a progress percentage.
  assert.doesNotMatch(text, /session this size can take/i);
  assert.doesNotMatch(text, /%/);
});

test('paginated history mode is named too, and unknown historyMode omits the label entirely', () => {
  const ctx = loadRenderer();
  const paginated = sessionWithOverlay({
    fileSize: 900 * 1024 * 1024,
    resume: { historyMode: 'paginated' },
  });
  ctx._render(paginated);
  assert.match(
    paginated.container.querySelector('.snapshot-loading-text').textContent,
    /\(900 MB, paginated history\)/,
  );

  const unknown = sessionWithOverlay({ fileSize: 10.8 * 1024 * 1024 * 1024 });
  ctx._render(unknown);
  assert.match(
    unknown.container.querySelector('.snapshot-loading-text').textContent,
    /loading this large session \(10\.8 GB\)/,
  );
});

test('slow-progress branch (any provider) also names the history mode when known', () => {
  const ctx = loadRenderer({
    _clientAgentTypeForSession: () => 'codex',
  });
  const s = sessionWithOverlay({
    fileSize: 200 * 1024 * 1024,
    resume: { historyMode: 'legacy' },
  });
  ctx._render(s);
  const text = s.container.querySelector('.snapshot-loading-text').textContent;
  assert.match(text, /Resuming Codex session \(200 MB, legacy history\)/);
});

test('unknown size keeps the unified headline and provider-named slow copy', () => {
  const ctx = loadRenderer();
  const s = sessionWithOverlay({ fileSize: 0 });
  ctx._render(s);
  const txt = s.container.querySelector('.snapshot-loading-text').textContent;
  assert.match(txt, /^Synchronizing session…\nResuming Codex session — \d+s…$/);
});

test('buttons are built once across repeated render ticks (idempotent)', () => {
  const ctx = loadRenderer();
  const s = sessionWithOverlay({ fileSize: 0 });
  ctx._render(s); ctx._render(s); ctx._render(s);
  const actions = s.container.querySelector('.snapshot-loading-overlay')
    .querySelector('.snapshot-loading-actions');
  assert.strictEqual(actions.children.length, 2, 'no duplicate buttons across ticks');
});

test('"Start a fresh session here" opens New Session pre-filled with cwd + codex', () => {
  let opened = 0, agent = null, cwdValue = null;
  const cwdInput = makeEl('input');
  const ctx = loadRenderer({
    showNewSessionModal() { opened++; },
    _selectAgentCard(v) { agent = v; },
    document: {
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => (id === 'ns-cwd' ? cwdInput : null),
    },
  });
  const s = sessionWithOverlay({ fileSize: 0, cwd: '/Users/example-me/proj' });
  ctx._render(s);
  const fresh = s.container.querySelector('.snapshot-loading-actions').children[0];
  fresh.onclick();
  cwdValue = cwdInput.value;
  assert.strictEqual(opened, 1);
  assert.strictEqual(agent, 'codex:');
  assert.strictEqual(cwdValue, '/Users/example-me/proj');
});

test('Claude uses its own label, transcript size, and fresh-session agent', () => {
  let selected = null;
  const ctx = loadRenderer({
    _clientAgentTypeForSession: () => 'claude',
    _selectAgentCard(value) { selected = value; },
    document: { createElement: (tag) => makeEl(tag), getElementById: () => null },
  });
  const s = sessionWithOverlay({ fileSize: 12 * 1024 * 1024, cwd: '/tmp/project' });
  ctx._render(s);
  const text = s.container.querySelector('.snapshot-loading-text').textContent;
  assert.match(text, /^Synchronizing session…\nResuming Claude session \(12 MB transcript\)/);
  s.container.querySelector('.snapshot-loading-actions').children[0].onclick();
  assert.strictEqual(selected, 'claude:');
});

test('"Reload render" re-requests a terminal restore frame for the session', () => {
  let reqId = null, reason = null, dims = null;
  const ctx = loadRenderer({
    _sendTerminalRestoreRequest(id, r, opts) { reqId = id; reason = r; dims = opts; },
  });
  const s = sessionWithOverlay({ fileSize: 0, term: { cols: 120, rows: 40 } });
  ctx._render(s);
  s.container.querySelector('.snapshot-loading-actions').children[1].onclick();
  assert.strictEqual(reqId, 'sess1234');
  assert.strictEqual(reason, 'reconcile');
  assert.strictEqual(dims.cols, 120);
  assert.strictEqual(dims.rows, 40);
});
