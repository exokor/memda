// @test-inputs: ../../../public/index.html ../../../public/js/app/worktrees-panel.js ../../../public/js/app/worktree-delete.js ../../../public/js/core/01-util.js ../../../public/js/index/
'use strict';
const S = require('../state');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../../../bin/frontend-source');
let panelProgram;
let deleteProgram;
require('node:test').before(async () => {
  [panelProgram, deleteProgram] = await Promise.all([
    captureFrontendProgram('js/app/worktrees-panel.js'), captureFrontendProgram('js/app/worktree-delete.js'),
  ]);
});

function readWorktreePanelSource() {
  return readFrontendSource('js/app/worktrees-panel.js'); // static declaration-position assertions only
}

function runWorktreePanelProgram(context, withDelete = false) {
  const fixtures = { ...context };
  runFrontendProgram(panelProgram, context);
  if (withDelete) runFrontendProgram(deleteProgram, context);
  Object.assign(context, fixtures); // retain the original unit state and collaborators
}

function loadMergeHelpers() {
  // The Worktrees panel lives in js/app/worktrees-panel.js (moved out of the inline blob).
  const html = readWorktreePanelSource();
  const start = html.indexOf('function _wtTrackedDirty');
  const end = html.indexOf('async function submitMergeWorktree', start);
  assert.ok(start > 0, 'expected tracked dirty helper in index.html or js/app/worktrees-panel.js');
  assert.ok(end > start, 'expected submitMergeWorktree after merge helpers');

  const elements = new Map();
  const toasts = [];
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: '',
        value: '',
        classList: {
          removed: [],
          remove(className) { this.removed.push(className); },
        },
      });
    }
    return elements.get(id);
  }

  const context = {
    _wtCache: { repoRoot: '/repo' },
    _wtModalState: {},
    document: { getElementById: element },
    toast(message, opts) { toasts.push({ message, opts }); },
  };
  vm.createContext(context);
  runWorktreePanelProgram(context);
  return { context, elements, toasts };
}

function loadSyncHelpers() {
  // The Worktrees panel lives in js/app/worktrees-panel.js (moved out of the inline blob).
  const html = readWorktreePanelSource();
  const start = html.indexOf('function _wtTrackedDirty');
  const end = html.indexOf('async function submitSyncWorktree', start);
  assert.ok(start > 0, 'expected tracked dirty helper in index.html or js/app/worktrees-panel.js');
  assert.ok(end > start, 'expected submitSyncWorktree after sync helpers');

  const elements = new Map();
  const toasts = [];
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: '',
        value: '',
        disabled: false,
        title: '',
        style: {},
        classList: {
          removed: [],
          remove(className) { this.removed.push(className); },
        },
      });
    }
    return elements.get(id);
  }

  const context = {
    _wtCache: { repoRoot: '/repo' },
    _wtModalState: {},
    document: { getElementById: element },
    toast(message, opts) { toasts.push({ message, opts }); },
  };
  vm.createContext(context);
  runWorktreePanelProgram(context);
  return { context, elements, toasts };
}

function loadResumeCwdHelpers() {
  const html = S.readDashboardClientSource(path.join(S.__dirname, '..'));
  const helpers = [
    S.extractFunctionSource(html, '_resumeWorktreeNameFromPath', { kind: 'function' }).text,
    S.extractFunctionSource(html, '_resumeCreateWorktreeBody', { kind: 'function' }).text,
  ].join('\n');

  const context = {
    console,
  };
  vm.createContext(context);
  vm.runInContext(helpers, context, { filename: 'dashboard-client#resume-cwd-helpers' });
  return context;
}

function createFakeTimerClock() {
  let now = 0;
  let nextTimerId = 1;
  const pending = new Map();
  const scheduled = [];
  return {
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      const delay = Math.max(0, Number(ms) || 0);
      const timer = { id, fn, delay, due: now + delay };
      pending.set(id, timer);
      scheduled.push(timer);
      return id;
    },
    clearTimeout(id) { pending.delete(id); },
    advance(ms) {
      const target = now + ms;
      const due = [...pending.values()]
        .filter((timer) => timer.due <= target)
        .sort((a, b) => a.due - b.due || a.id - b.id);
      for (const timer of due) {
        if (!pending.delete(timer.id)) continue;
        now = timer.due;
        timer.fn();
      }
      now = target;
    },
    advanceNext() {
      const next = [...pending.values()].sort((a, b) => a.due - b.due || a.id - b.id)[0];
      if (!next) return false;
      this.advance(next.due - now);
      return true;
    },
    nextDue() {
      const next = [...pending.values()].sort((a, b) => a.due - b.due || a.id - b.id)[0];
      return next && next.due;
    },
    get now() { return now; },
    scheduled,
  };
}

async function settleWithFakeTimers(promise, clock, maxSteps = 20) {
  let outcome;
  promise.then(
    (value) => { outcome = { value }; },
    (error) => { outcome = { error }; },
  );
  for (let step = 0; step < maxSteps && !outcome; step++) {
    await new Promise((resolve) => setImmediate(resolve));
    if (outcome) break;
    assert.ok(clock.advanceNext(), `operation did not settle within ${maxSteps} scheduled timer steps`);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(outcome, `operation did not settle within ${maxSteps} scheduled timer steps`);
  if (outcome.error) throw outcome.error;
  return outcome.value;
}

function loadWorktreeCreateProgressHelpers(fetchImpl, timers = globalThis) {
  // The Worktrees panel lives in js/app/worktrees-panel.js (moved out of the inline blob).
  const html = readWorktreePanelSource();
  const coreUtil = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', '01-util.js'), 'utf8');
  const start = html.indexOf('var _wtCreateProgressState = null;');
  const end = html.indexOf('async function submitCreateWorktree', start);
  assert.ok(start > 0, 'expected worktree progress state in index.html or js/app/worktrees-panel.js');
  assert.ok(end > start, 'expected submitCreateWorktree after progress helpers');

  const closedModals = [];
  const context = {
    state: { token: 'test-token' },
    fetch: fetchImpl,
    AbortController,
    crypto: { randomUUID: () => 'create-request-1' },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    closeModal(id) { closedModals.push(id); },
    toast() {},
    document: { getElementById() { return null; } },
  };
  vm.createContext(context);
  vm.runInContext(coreUtil, context, { filename: 'public/js/core/01-util.js' });
  runWorktreePanelProgram(context);
  context.__closedModals = closedModals;
  return context;
}

// _nsSetWorktreeAvailable gates the "Use Worktree" option on the chosen folder
// being a Git work tree. The full slice is small and self-contained once its two
// collaborators (toggleWorktreeFields, _nsSetWorktreeHint) are stubbed.
function loadWorktreeAvailability() {
  // The gate moved out of the inline
  // dashboard into its own classic script (index.html is at its file-size freeze ceiling), so the
  // slice is read from that file — the same bytes public/index.html loads by tag.
  const html = S.WORKTREE_GATE_SOURCE;
  const start = html.indexOf('function _nsSetWorktreeAvailable');
  const end = html.indexOf('function _nsApplyWorktreeRecommendation', start);
  assert.ok(start > 0, 'expected _nsSetWorktreeAvailable in js/new-session-worktree-gate.js');
  assert.ok(end > start, 'expected _nsApplyWorktreeRecommendation after it');

  const checkbox = { id: 'ns-worktree', disabled: false, checked: false };
  const label = { style: {} };
  const row = { id: 'ns-worktree-row', style: {}, querySelector(sel) { return sel === 'label' ? label : null; } };
  const hint = { id: 'ns-worktree-hint' };
  const elements = { 'ns-worktree': checkbox, 'ns-worktree-row': row, 'ns-worktree-hint': hint };
  const calls = { toggle: 0, hints: [] };

  const context = {
    _nsWorktreeUnavailable: false,
    document: { getElementById(id) { return elements[id] || null; } },
    toggleWorktreeFields() { calls.toggle++; },
    _nsSetWorktreeHint(text) { calls.hints.push(text); },
  };
  vm.createContext(context);
  vm.runInContext(html.slice(start, end), context, { filename: 'index.html#worktree-availability' });
  return { context, checkbox, row, label, calls };
}

// The dashboard's real chip renderer and amber attention gate: the presenter decides WHICH
// checkout, provenance and counts reach them; index.html's branchBadgeHtml/escHtml stay the only
// renderer (no styling change).
function loadBranchBadgeRenderer() {
  const html = S.readDashboardClientSource(path.join(S.__dirname, '..'));
  const coreUtil = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', '01-util.js'), 'utf8');
  const context = { SessionWorkspaceTracking: S.WorkspaceTracking, window: {} };
  vm.createContext(context);
  installGitCountText(context);
  vm.runInContext(coreUtil, context, { filename: 'public/js/core/01-util.js' });
  vm.runInContext([
    S.extractFunctionSource(html, 'branchDisplayParts', { kind: 'function' }).text,
    S.extractFunctionSource(html, 'branchDisplayTitle', { kind: 'function' }).text,
    S.extractFunctionSource(html, 'branchBadgeHtml', { kind: 'function' }).text,
    S.extractFunctionSource(html, 'workspaceTrackingAttentionStatus', { kind: 'function' }).text,
  ].join('\n'), context, { filename: 'index.html#branch-badge' });
  return context;
}

function trackingRow(selection = S.SELECTED_B, overrides = {}) {
  return {
    sessionEpoch: 2, selectionVersion: 3,
    workspaceKey: selection.workspaceKey, workspaceIncarnation: selection.workspaceIncarnation,
    selection, ...overrides,
  };
}

// A top-level `function name(...)` up to the next top-level declaration (nested functions are
// indented, so they never end the slice early).
function functionRegion(source, declaration) {
  const start = source.indexOf(declaration);
  assert.ok(start > 0, `expected ${declaration} in the client source`);
  const ends = ['\nfunction ', '\nasync function ']
    .map((marker) => source.indexOf(marker, start + declaration.length))
    .filter((index) => index > 0);
  return source.slice(start, ends.length ? Math.min(...ends) : source.length);
}

// classList is a view over className, like the browser's: the chip sets className directly.
function stubElement(id, tagName = 'div') {
  const el = {
    id,
    tagName,
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    className: '',
    title: '',
    hidden: false,
    removed: false,
    onclick: null,
    dataset: {},
    attributes: {},
    children: [],
    style: { display: '', background: '', setProperty() {} },
    appendChild(child) { this.children.push(child); return child; },
    remove() { this.removed = true; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); },
    querySelector() { return null; },
    querySelectorAll(selector) {
      const wanted = String(selector).replace(/^\./, '').split(/\s+/);
      return this.children.filter((child) => wanted.every((cls) => String(child.className || '').split(/\s+/).includes(cls)));
    },
    closest() { return null; },
    addEventListener() {},
  };
  el.classList = {
    add(name) { if (!this.contains(name)) el.className = (String(el.className) + ' ' + name).trim(); },
    remove(name) { el.className = String(el.className).split(/\s+/).filter((token) => token && token !== name).join(' '); },
    contains(name) { return String(el.className).split(/\s+/).includes(name); },
    toggle(name, on) {
      const want = on === undefined ? !this.contains(name) : !!on;
      if (want) this.add(name); else this.remove(name);
    },
  };
  return el;
}

// A machine card's text lines (name / sub / load) moved inside a single .ns-card-text
// wrapper so the compact card is a CSS row change. The stub's querySelectorAll only walks DIRECT
// children, so a card's lines are read through this helper the same way the stylesheet reaches them.
function machineCardLines(card, className) {
  const text = (card && card.children ? card.children : []).find((child) => child.className === 'ns-card-text');
  const lines = text ? text.children : [];
  return className ? lines.filter((child) => child.className === className) : lines;
}

function loadMachineClient() {
  const chipStart = S.COMMANDS_SOURCE.indexOf('// ── Machine chip');
  const chipEnd = S.COMMANDS_SOURCE.indexOf('function createSessionsOverviewTab()');
  const surfacesStart = S.COMMANDS_SOURCE.indexOf('// Machine surfaces');
  // The Settings → Machines card (and its `_initMachinesCard();` call site) is gone; the
  // surfaces block now ends where the next marker begins.
  const surfacesEnd = S.COMMANDS_SOURCE.indexOf('// ── Resume-blocked open-on-machine');
  assert.ok(chipStart > 0 && chipEnd > chipStart, 'expected the machine chip block');
  assert.ok(surfacesStart > 0 && surfacesEnd > surfacesStart, 'expected the machine surfaces block');

  // The section is a disclosure —
  // #ns-machine-toggle collapses the grid, the hint and the Manage-machines link, and there is NO
  // wrapper element of its own, so the stub keeps the toggle, the grid, the hidden input and the hint
  // as siblings exactly as public/index.html ships them. The module's render gate asks for the toggle
  // by id and its one sync function writes each of those nodes' display.
  const ids = ['ns-machine', 'ns-machine-grid', 'ns-machine-toggle', 'ns-machine-hint',
    'ns-agent', 'ns-cwd', 'ns-label', 'ns-worktree', 'ns-worktree-name', 'ns-mcp-profile'];
  const elements = new Map(ids.map((id) => [id, stubElement(id, id === 'ns-machine' || id === 'ns-worktree' ? 'input' : 'div')]));
  elements.get('ns-machine-toggle').tagName = 'button';
  elements.get('ns-machine-toggle').attributes['aria-controls'] = 'ns-machine-grid';
  elements.get('ns-machine-toggle').attributes['aria-expanded'] = 'true';
  const sent = [];
  const toasts = [];
  const worktreeCalls = [];
  const resets = { count: 0 };
  const pickerState = { fsSuggest: null, createCwd: '', projects: [], projectsLoaded: false, machine: '' };

  const context = {
    console,
    location: { hash: '', hostname: 'localhost' },
    window: {},
    state: { token: 'test-token', sessions: new Map() },
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => stubElement('', tag),
      addEventListener() {},
    },
    escHtml: (value) => String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    timeAgo: () => '5m ago',
    _nsPathReset: (value) => { resets.count += 1; const cwd = elements.get('ns-cwd'); if (cwd) cwd.value = value || ''; pickerState.prefillCwd = String(value || ''); }, // as index.html's reset: clears the field
    _nsPathPickerState: pickerState, nsMachineDefaultFolder: () => ({ path: '', reason: '' }), // no box recency in this harness
    _nsPathRenderSuggestions() {},
    _nsPathUpdateValidation() {},
    _nsPathEffectiveQuery: (value) => String(value || ''),
    _nsNormalizeCwdForCompare: (value) => String(value || ''),
    getLastSessionCwd: () => '/Users/example-someone/last',
    _nsRememberMcpProfileForCwd() {},
    _estimateNewSessionTermDims: () => null,
    _nsWorktreeNamespaceForAgent: () => 'claude',
    _wtCreateWithProgress: (opts, progress) => {
      worktreeCalls.push({ opts, progress });
      return Promise.resolve({ path: '/home/example/.worktrees/wt-x' });
    },
    send: (msg) => { sent.push(msg); },
    closeModal() {},
    toast: (message, opts) => { toasts.push({ message, opts }); },
  };
  vm.createContext(context);
  // public/index.html:40 loads the ONE owner-label helper before every module that names a machine
  // (`machineChipPresentation` reads the bare `CTMMachineLabel`); a realm without it takes the
  // no-helper branch and never proves the ladder. The page's order is the order below.
  vm.runInContext(S.MACHINE_OWNER_LABEL_SOURCE, context, { filename: 'machine-owner-label.js' });
  vm.runInContext(S.MACHINE_POOL_HUB_BRIDGE_SOURCE, context, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(S.MACHINE_POOL_SHARED_SOURCE, context, { filename: 'machine-pool-shared.js' });
  vm.runInContext(S.COMMANDS_SOURCE.slice(chipStart, chipEnd), context, { filename: 'session-commands.js#machine-chip' });
  vm.runInContext(S.COMMANDS_SOURCE.slice(surfacesStart, surfacesEnd), context, { filename: 'session-commands.js#machine-surfaces' });
  // The disclosure/filter half is its own classic script, loaded by the page immediately after
  // session-commands.js. It reads that file's surfaces (#_nsMachineState, machineCardView, …) at call
  // time, so it runs here last.
  vm.runInContext(S.MACHINE_SECTION_SOURCE, context, { filename: 'js/new-session-machine-section.js' });
  vm.runInContext(functionRegion(S.COMMANDS_SOURCE, 'function createSession() {'), context, { filename: 'session-commands.js#createSession' });
  vm.runInContext(functionRegion(S.COMMANDS_SOURCE, 'function resumeBlockedOpenOnMachineAction('), context, { filename: 'session-commands.js#open-on-machine' });
  return { context, elements, sent, toasts, worktreeCalls, resets, pickerState };
}

// The phone half. public/m/app.js is one IIFE, so — exactly like the desktop surfaces block
// above — the machine block is sliced out and run in its own context with the phone's own escape.
// The block now reaches from the machine-surfaces header down to openNewSessionSheet(), because the picker
// (phoneMachineOptionsHtml / phoneMachinePickerMode) moved below loadMachines() when the Machines page
// itself was handed to public/m/machines.js. public/m/index.html runs machine-pool-shared.js first.
function loadPhoneMachineClient(machines = []) {
  const start = S.MOBILE_APP_SOURCE.indexOf('  // ── Machine surfaces');
  const end = S.MOBILE_APP_SOURCE.indexOf('  async function openNewSessionSheet()');
  assert.ok(start > 0 && end > start, 'expected the phone machine surfaces block');
  const context = {
    console,
    // The phone's own registry store: phoneMachineDisplayName reads state.machines.
    state: { machines },
    // The page's own globals the picker may touch; nothing here is called at load.
    window: {},
    $: () => null,
    document: { addEventListener() {} },
    esc: (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch])),
  };
  vm.createContext(context);
  // public/m/index.html:554 loads the ONE owner-label helper before every module that names a machine
  // (`phoneMachineDisplayName` reads `globalThis.CTMMachineLabel`); a realm without it takes the
  // no-helper branch and never proves the ladder. The page's order is the order below.
  vm.runInContext(S.MACHINE_OWNER_LABEL_SOURCE, context, { filename: 'machine-owner-label.js' });
  vm.runInContext(S.MACHINE_POOL_HUB_BRIDGE_SOURCE, context, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(S.MACHINE_POOL_SHARED_SOURCE, context, { filename: 'machine-pool-shared.js' });
  vm.runInContext(S.MOBILE_APP_SOURCE.slice(start, end), context, { filename: 'm/app.js#machine-surfaces' });
  return context;
}

// phone = desktop parity. public/index.html:4471-4481 shows a machine-scoped
// error frame verbatim; the phone dispatcher dropped every 'error' frame. showMobileMachineError is
// the phone's copy of that rule and calls the phone's existing toast helper (public/m/app.js:13662).
function loadPhoneErrorFrameClient() {
  const start = S.MOBILE_APP_SOURCE.indexOf('  function showMobileMachineError(');
  const end = S.MOBILE_APP_SOURCE.indexOf('  function dispatchMobileWsMessage(', start);
  assert.ok(start > 0 && end > start, 'expected the phone machine-error frame helper');
  const toasts = [];
  const context = { console, toast: (message) => { toasts.push(String(message)); } };
  vm.createContext(context);
  vm.runInContext(S.MOBILE_APP_SOURCE.slice(start, end), context, { filename: 'm/app.js#machine-error-frame' });
  return { context, toasts };
}

// The ONE source of the landing chip's text — public/js/landing-chip-text.js.
// Both pages carry a <script> for it, so both surfaces here get the module's own object under the
// name the pages see (`window.CTMLandingChipText`): a surface that stopped delegating to the module
// now fails in this file instead of agreeing with itself. It is taken through require() — the same
// file, the same object (the module exports it too) — so this loader adds no read site to the
// input-ownership ratchet that counts the reads in this family.
const CTMLandingChipText = require('../../../public/js/landing-chip-text.js');

function installLandingChipText(context) {
  context.window = context.window || {};
  context.window.CTMLandingChipText = CTMLandingChipText;
  return CTMLandingChipText;
}

// The ONE source of the git count chip's text — public/js/git-count-text.js.
// Both pages carry a <script> for it, so both surfaces here get the module's own object under the name
// the pages see (`window.CTMGitCountText`): a surface that stopped delegating to the module now fails
// in this file instead of agreeing with itself.
const CTMGitCountText = require('../../../public/js/git-count-text.js');

function installGitCountText(context) {
  context.window = context.window || {};
  context.window.CTMGitCountText = CTMGitCountText;
  return CTMGitCountText;
}

// The module on its own — what a require() of that file returns to node.
function loadLandingChipTextModule() {
  return CTMLandingChipText;
}

function loadLandingBadge() {
  const html = S.readDashboardClientSource(path.join(S.__dirname, '..'));
  const coreUtil = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', '01-util.js'), 'utf8');
  const win = {};
  const context = {
    window: win,
    SessionWorkspaceTracking: S.WorkspaceTracking,
    // The sidebar's own branch reader; the landing label uses it when the attention row is absent.
    activeSessionBranchName: (s) => (s && s.meta && s.meta.branch) || '',
  };
  vm.createContext(context);
  installLandingChipText(context);
  installGitCountText(context);
  vm.runInContext(coreUtil, context, { filename: 'public/js/core/01-util.js' });
  vm.runInContext(
    S.LANDING_DESKTOP_FUNCTIONS
      .map((name) => S.extractFunctionSource(html, name, { kind: 'function' }).text)
      .join('\n'),
    context,
    { filename: 'index.html#landing-badge' },
  );
  return context;
}

function loadPhoneLandingFormatters() {
  // A real browser loads public/js/core/01-util.js first, so the phone's `esc` delegates to
  // window.escHtml — the same helper the desktop formatter uses. Reproduce that here, or the two
  // sides would be compared under different escape rules than the app runs with.
  const coreUtil = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', '01-util.js'), 'utf8');
  const win = {};
  const context = { window: win, console };
  vm.createContext(context);
  installLandingChipText(context);
  vm.runInContext(coreUtil, context, { filename: 'public/js/core/01-util.js' });
  win.escHtml = context.escHtml;
  vm.runInContext(
    ['landingQueueText', 'landingTitleText', 'landingOf', 'landingChipText']
      .map((name) => S.extractFunctionSource(S.MOBILE_APP_SOURCE, name, { kind: 'function' }).text)
      .join('\n'),
    context,
    { filename: 'public/m/app.js#landing-chip' },
  );
  return context;
}

// A workspaceTracking row whose snapshot matches the selected version and is fresh + known, so the
// presenter renders it exactly as the server projection would (the same shape trackingRow() builds).
function landingTrackingRow(landing, gitOverrides = {}, selectionOverrides = {}) {
  return trackingRow(S.SELECTED_B, {
    selection: { ...S.SELECTED_B, ...selectionOverrides },
    landing,
    git: {
      workspaceKey: S.SELECTED_B.workspaceKey,
      workspaceIncarnation: S.SELECTED_B.workspaceIncarnation,
      state: 'known', freshness: 'fresh', errorCode: null,
      checkout: { kind: 'branch', branch: 'feature/b', ref: 'refs/heads/feature/b', oid: 'b'.repeat(40) },
      tracked: { state: 'known', dirtyPaths: 2 },
      integration: { state: 'known', patchUniqueCommits: 3, baseRef: 'main', mergeEffect: 'changes' },
      ...gitOverrides,
    },
  });
}

function landingSession(tracking, branch = 'feature/b') {
  return { id: 'sess-1', meta: { branch, workspaceTracking: tracking } };
}

// The whole phone chip path: the landing formatters PLUS the tag/mark builders that mount them,
// with `sessionWorktreeDiff` real (a card with no worktree status yields null) and the two
// worktree-sheet helpers stubbed (they are never reached on the landing-only path).
function loadPhoneSessionSurfaces() {
  const coreUtil = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', '01-util.js'), 'utf8');
  const win = {};
  const context = { window: win, console };
  vm.createContext(context);
  installLandingChipText(context);
  installGitCountText(context);
  vm.runInContext(coreUtil, context, { filename: 'public/js/core/01-util.js' });
  win.escHtml = context.escHtml;
  vm.runInContext([
    // The two sheet helpers are stand-ins; the real `sessionWorktreeDiff` below is what decides
    // `null` vs a diff, and that is the path under test. The two helpers THROW if reached, so a
    // missing guard surfaces as a failure rather than a silent null.
    'function worktreeFinishTarget() { throw new Error("worktreeFinishTarget must not be called without a diff"); }',
    'function worktreeFinishDataset() { throw new Error("worktreeFinishDataset must not be called without a diff"); }',
  ].join('\n'), context, { filename: 'public/m/app.js#test-stubs' });
  vm.runInContext([
    'landingQueueText', 'landingTitleText', 'landingOf', 'landingChipText',
    // `firstKnownCount`/`diffCountTitle` now live on the shared `window.CTMGitCountText` module
    // (installed above), the same object the shipped phone reads — so they are not extracted here.
    'esc', 'pluralize', 'isMainBranch', 'sessionWorktreeDiff',
    'sessionDiffCountText', 'sessionDiffMark', 'sessionLandingMark', 'sessionDiffTags',
  ].map((name) => S.extractFunctionSource(S.MOBILE_APP_SOURCE, name, { kind: 'function' }).text).join('\n'),
  context,
  { filename: 'public/m/app.js#session-surfaces' });
  return context;
}
// The delete dialog has to carry the
// row's real absolute path -- that path is the identity the API deletes by, so a
// stale row can never fall back to a reusable name. A typed missing/ambiguous
// refusal must refresh the stale list without losing the deletion error.
// Both complete public responses execute once, then the original DOM/fetch
// collaborators are installed for the delete entry-point assertions.
function loadDeleteHelpers(options = {}) {

  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: '',
        value: '',
        checked: false,
        disabled: false,
        style: {},
        firstChild: null,
        children: [],
        appendChild(child) {
          this.children.push(child);
          this.firstChild = this.children[0] || null;
          return child;
        },
        removeChild(child) {
          this.children = this.children.filter((entry) => entry !== child);
          this.firstChild = this.children[0] || null;
          return child;
        },
        classList: {
          removed: [],
          remove(className) { this.removed.push(className); },
          contains() { return false; },
        },
      });
    }
    return elements.get(id);
  }

  const toasts = [];
  const closedModals = [];
  const refreshes = [];
  const requests = [];
  const queued = (options.responses || []).slice();

  const context = {
    state: { token: 'test-token' },
    _wtCache: { repoRoot: '/repo' },
    _wtModalState: {},
    document: {
      getElementById: element,
      querySelector() { return element('wt-delete-cancel'); },
      createElement(tagName) { return { tagName, textContent: '', style: {}, appendChild() {} }; },
    },
    setInterval: () => 0,
    clearInterval: () => {},
    toast(message, opts) { toasts.push({ message, opts }); },
    closeModal(id) { closedModals.push(id); },
    loadWorktreesPanel(...args) {
      refreshes.push(args);
      return options.refreshError ? Promise.reject(options.refreshError) : Promise.resolve();
    },
    async fetch(url, opts) {
      requests.push({ url, method: (opts || {}).method || 'GET' });
      if (queued.length === 0) throw new Error('unexpected worktree fetch: ' + url);
      const next = queued.shift();
      return { ok: next.ok !== false, status: next.status || 200, json: async () => next.body || {} };
    },
  };
  vm.createContext(context);
  runWorktreePanelProgram(context, true);
  return { context, elements, toasts, closedModals, refreshes, requests };
}

exports.loadMergeHelpers = loadMergeHelpers;
exports.loadDeleteHelpers = loadDeleteHelpers;
exports.loadSyncHelpers = loadSyncHelpers;
exports.loadResumeCwdHelpers = loadResumeCwdHelpers;
exports.createFakeTimerClock = createFakeTimerClock;
exports.settleWithFakeTimers = settleWithFakeTimers;
exports.loadWorktreeCreateProgressHelpers = loadWorktreeCreateProgressHelpers;
exports.loadWorktreeAvailability = loadWorktreeAvailability;
exports.loadBranchBadgeRenderer = loadBranchBadgeRenderer;
exports.trackingRow = trackingRow;
exports.functionRegion = functionRegion;
exports.stubElement = stubElement;
exports.machineCardLines = machineCardLines;
exports.loadMachineClient = loadMachineClient;
exports.loadPhoneMachineClient = loadPhoneMachineClient;
exports.loadPhoneErrorFrameClient = loadPhoneErrorFrameClient;
exports.loadLandingBadge = loadLandingBadge;
exports.loadPhoneLandingFormatters = loadPhoneLandingFormatters;
exports.loadLandingChipTextModule = loadLandingChipTextModule;
exports.CTMLandingChipText = CTMLandingChipText;
exports.landingTrackingRow = landingTrackingRow;
exports.landingSession = landingSession;
exports.loadPhoneSessionSurfaces = loadPhoneSessionSurfaces;
