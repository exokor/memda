// @test-inputs: ../../../public/js/core/program-groups.js ../../../public/js/core/worker-tree.js ../../../public/js/core/active-session-tree.js
'use strict';
const S = require('../state');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');



// Load the current renderer harness, then re-declare the two pre-fix functions
// in its VM context: a top-level `function` declaration in a vm script lands on
// the context's global object, so the fixture's declaration wins for every call
// the RED side makes, while the GREEN side (loadActiveSessionRenderer() alone)
// keeps the fixed working-tree renderer. The historical bodies call
// sessionLifecycleView / _lifecycleCompactMemory / escHtml /
// activeSessionAgentOutputAtMs, all of which the current harness still installs.
function loadPreFixRenderer() {
  const loaded = loadActiveSessionRenderer();
  vm.runInContext(S.PRE_FIX_FUNCTIONS_SOURCE, loaded.context, { filename: 'tests/fixtures/active-session-pre-fix-functions.js' });
  return loaded;
} // key -> vm.Script

function _cachedScript(cache, key, source, filename) {
  let script = cache.get(key);
  if (!script) {
    script = new vm.Script(source, { filename });
    cache.set(key, script);
  }
  return script;
}

function loadActiveSessionRenderer(htmlPath) {
  const currentSource = !htmlPath;
  // readDashboardClientSourceMasked() is memoized — this call is cheap on
  // every invocation after the first, for BOTH the source and its masked variant,
  // since this file calls loadActiveSessionRenderer() ~25x per run.
  const currentSourceLoaded = currentSource
    ? S.readDashboardClientSourceMasked(path.join(S.__dirname, '..'))
    : null;
  const html = currentSource ? currentSourceLoaded.source : fs.readFileSync(htmlPath, 'utf8');
  const coreUtil = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', '01-util.js'), 'utf8');
  const start = html.indexOf('// --- Active Sessions: sort + collapse state ---');
  const end = html.indexOf('// Determine session status:', start);
  assert.ok(start > 0, 'expected active session render block in index.html');
  assert.ok(end > start, 'expected session status block after active session renderer');

  // Minimal fake DOM for the keyed-diff renderer (_patchKeyedSessionList +
  // _sessionListHtmlToNode in index.html). Each fake node stores its raw outerHTML
  // (no real parsing — the renderer's unit strings are single-root elements, and
  // the assertions only read `list.html` as a concatenated string). Siblings are
  // computed live from the parent's childNodes so nextSibling stays correct
  // across removeChild/insertBefore/replaceChild during the patch loop.
  function fakeNode(outerHTML) {
    return {
      outerHTML,
      parentNode: null,
      get nextSibling() {
        if (!this.parentNode) return null;
        const i = this.parentNode.childNodes.indexOf(this);
        return i >= 0 && i + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[i + 1] : null;
      },
    };
  }
  const list = {
    childNodes: [],
    style: {},
    querySelector() { return null; },
    get firstChild() { return this.childNodes[0] || null; },
    get html() { return this.childNodes.map(n => n.outerHTML || '').join(''); },
    appendChild(child) {
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentNode = this;
      const existingIndex = this.childNodes.indexOf(child);
      if (existingIndex >= 0) this.childNodes.splice(existingIndex, 1);
      if (!ref) { this.childNodes.push(child); return child; }
      const i = this.childNodes.indexOf(ref);
      if (i < 0) this.childNodes.push(child);
      else this.childNodes.splice(i, 0, child);
      return child;
    },
    removeChild(child) {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) this.childNodes.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    replaceChild(newChild, oldChild) {
      const i = this.childNodes.indexOf(oldChild);
      if (i < 0) return oldChild;
      newChild.parentNode = this;
      this.childNodes[i] = newChild;
      oldChild.parentNode = null;
      return oldChild;
    },
    get textContent() { return this._textContent || ''; },
    set textContent(value) {
      this._textContent = value;
      if (value === '') this.childNodes.splice(0, this.childNodes.length);
    },
  };
  const divider = {
    classList: {
      values: new Set(),
      toggle(name, enabled) {
        if (enabled) this.values.add(name);
        else this.values.delete(name);
      },
      contains(name) { return this.values.has(name); },
    },
    attrs: {},
    title: '',
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return this.attrs[name]; },
  };
  const savedPrefs = [];
  const recentSearch = { value: '' };

  // AGENT_LABELS is a module-level const in index.html that the active-session
  // render block reads; the sandbox must provide it or the block throws
  // "AGENT_LABELS is not defined". Mirror the page's map (source of truth:
  // index.html `const AGENT_LABELS = ...`); an unknown agent falls back to
  // 'Session' on the page, so a missing key here is harmless, not a silent pass.
  const AGENT_LABELS = {
    memda: 'Memda', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode',
    cursor: 'Cursor', claude: 'Claude Code', 'claude-desktop': 'Claude Desktop', shell: 'Shell',
  };

  const context = {
    AGENT_LABELS,
    Date,
    Map,
    Set,
    state: { sessions: new Map(), activeTab: null, tabOrder: [] },
    allRecentSessions: [],
    currentProjectFilter: '',
    currentAgentFilter: '',
    SessionSearchUtils: {
      ...S.SessionSearchUtils,
      stripWorktreePath(value) {
        return S.SessionSearchUtils.stripWorktreePath(value);
      },
      normalizeRecentAgentType(value) {
        return S.SessionSearchUtils.normalizeRecentAgentType(value);
      },
      recentAgentFilterLabel(agent) {
        return S.SessionSearchUtils.recentAgentFilterLabel(agent) || AGENT_LABELS[agent] || agent || '';
      },
      normalizeSearchValue(value) { return S.SessionSearchUtils.normalizeSearchValue(value); },
      activeSessionMatchesQuery(fields, query) { return S.SessionSearchUtils.activeSessionMatchesQuery(fields, query); },
    },
    _sessionAgentSessionIds() { return []; },
    _sessionOwnershipMeta(session) {
      const meta = (session && session.meta) || session || {};
      return meta.ownership || {
        ownerInstanceId: meta.ownerInstanceId || meta.owner_instance_id || meta.currentOwnerInstanceId || meta.current_owner_instance_id || '',
        originInstanceId: meta.originInstanceId || meta.origin_instance_id || '',
        executionHostInstanceId: meta.executionHostInstanceId || meta.execution_host_instance_id || '',
        syncStatus: meta.syncStatus || meta.sync_status || '',
        readonly: meta.readOnlyMirror === true || meta.read_only_mirror === true,
      };
    },
    _sessionReadOnlyMirror(sessionOrId) {
      const session = typeof sessionOrId === 'string' ? context.state.sessions.get(sessionOrId) : sessionOrId;
      const ownership = context._sessionOwnershipMeta(session);
      return !!(ownership.readonly || ownership.readOnly);
    },
    _cleanFirstMessage(value) { return value; },
    document: {
      getElementById(id) {
        if (id === 'session-list') return list;
        if (id === 'sidebar-v-resize') return divider;
        if (id === 'active-sort' || id === 'active-header-counts') return null; // header badges: absent here, sync takes its no-element path
        if (id === 'recent-search') return recentSearch; // active filter reads the search box
        assert.fail(`unexpected getElementById(${id})`);
        return list;
      },
      createElement(tag) {
        if (tag === 'template') {
          // _sessionListHtmlToNode does: tpl.innerHTML = html; return tpl.content.firstElementChild
          // Each unit string is a single root element, so capture it as the firstElementChild.
          // (XSS is not a concern here — this fake mirrors the renderer's own real-DOM
          // template parsing, and the HTML is built by index.html, not user input.)
          const tpl = {
            content: { firstElementChild: null },
            set innerHTML(html) { tpl.content.firstElementChild = fakeNode(html); },
            get innerHTML() { return tpl.content.firstElementChild?.outerHTML || ''; },
          };
          return tpl;
        }
        return { tag, style: {}, textContent: '' };
      },
    },
    SessionActivityUtils: {
      ...S.SessionActivityUtils,
      ACTIVE_STATUS_RANK: { running: 0, resuming: 1, waiting: 2, idle: 3, exited: 4 },
      // The `compareActiveByStatusThenActivity() { return 0; }`
      // stub that used to live here was dead weight — the sliced
      // active-session render block never calls
      // `SessionActivityUtils.compareActiveByStatusThenActivity`; it calls
      // the module-local `compareActiveByStatusThenDisplayOrder(...)`
      // (index.html), which reads `SessionActivityUtils.sessionRecency()`
      // via `activeSessionAgentOutputAtMs()` instead. Removed along with the
      // now-deleted dead comparator itself (see session-activity-utils.js).
      sessionTouchedAtMs(session) { return session.meta?.lastActivity || 0; },
    },
    getSessionStatus() { return { cls: 'idle', text: 'Idle' }; },
    activeSessionDisplayLabel(session, id) { return session.meta?.title || id; },
    branchBadgeHtml() { return ''; },
    // Hub machine chip + the grouping module are loaded for REAL below (real sessionMachineFacts,
    // machineChipHtml, active-session-groups.js), not stubbed.
    worktreeAttentionBadge() { return ''; },
    providerIconSvg() { return ''; },
    _clientAgentTypeForSession(session) {
      const cmd = String(session?.meta?.cmd || session?.cmd || '').toLowerCase();
      if (cmd.includes('codex')) return 'codex';
      if (cmd.includes('memda')) return 'memda';
      return 'claude';
    },
    _clientNormalizeAgentType(value) {
      return context.SessionSearchUtils.normalizeRecentAgentType(value);
    },
    escHtml(value) {
      return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    },
    savePref(key, value) { savedPrefs.push({ key, value }); },
    // Recent-follows-Computers: a source change reloads Recent; the sandbox records the call.
    loadRecentSessions() { context.__recentReloads = (context.__recentReloads || 0) + 1; return Promise.resolve(); },
  };
  vm.createContext(context);
  _cachedScript(S._coreUtilScriptCache, coreUtil, coreUtil, 'public/js/core/01-util.js')
    .runInContext(context);
  // The ONE client title renderer — TITLE_SOURCE_LABEL + titleViewText +
  // TITLE_TIER_RANK + legacyTitleView, the contiguous declaration block at the top of
  // public/js/core/session-selectors.js. `active-session-search-fields.js` routes its "Recent title"
  // field through titleViewText/legacyTitleView, so both must exist in this sandbox. Only that block is
  // loaded — the rest of the file defines getSessionStatus/activeSessionDisplayLabel, which this sandbox
  // deliberately stubs (lines above), so loading the whole file would clobber them.
  const selectorsSource = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', 'session-selectors.js'), 'utf8');
  const titleApiSource = selectorsSource.slice(0, selectorsSource.indexOf('\nfunction _deliveryBlockedActionNames'));
  for (const declaration of ['const TITLE_SOURCE_LABEL', 'function titleViewText', 'const TITLE_TIER_RANK', 'function legacyTitleView']) {
    assert.ok(titleApiSource.includes(declaration), `session-selectors.js must still declare ${declaration} in its top block`);
  }
  vm.runInContext(titleApiSource, context);
  vm.runInContext(fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'active-session-search-fields.js'), 'utf8'), context); // the shared Active search fields
  // activeSessionProjectLabels resolves each project key through globalThis.CtmFsPath, the
  // client's ONE copy of the path rules that public/index.html loads before the renderer. The sandbox
  // must carry it too, or every project label degrades to "(no project)".
  vm.runInContext(fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', 'fs-path.js'), 'utf8'), context);
  const extractedDeps = currentSource
    ? _currentSourceExtractedDeps(html, currentSourceLoaded.masked)
    : '';
  const rendererSource = `${html.slice(start, end)}\n${extractedDeps}\n${['program-groups', 'worker-tree', 'active-session-tree'].map((n) => fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', n + '.js'), 'utf8')).join('\n')}`; // The tree model + the two rules it resolves load into the SAME sandbox as the renderer slice.
  _cachedScript(S._machineScriptCache, 'machine', S.MACHINE_FACTS_SOURCE, 'session-commands.js#machine-chip')
    .runInContext(context);
  _cachedScript(S._machineScriptCache, 'groups', S.ACTIVE_GROUPS_SOURCE, 'active-session-groups.js')
    .runInContext(context);
  _cachedScript(S._machineScriptCache, 'recent-machine', S.RECENT_MACHINE_SOURCE, 'recent-machine-source.js')
    .runInContext(context);
  const rendererKey = htmlPath || 'current';
  _cachedScript(S._rendererScriptCache, rendererKey, rendererSource, 'index.html#active-session-renderer')
    .runInContext(context);
  return { context, list, divider, savedPrefs, recentSearch };
}

function _currentSourceExtractedDeps(html, maskedSource) {
  if (S._extractedDepsCacheKey === maskedSource) return S._extractedDepsCacheValue;
  const order = JSON.parse(fs.readFileSync(
    path.join(S.__dirname, '..', 'public', 'js', 'dashboard-client-function-order.json'),
    'utf8',
  )).functions;
  const first = order.indexOf('activeSessionObservedTimeMs');
  const last = order.indexOf('isActiveSortByActivity');
  assert.ok(first >= 0 && last >= first, 'active-session logical function range must remain registered');
  const extractedDeps = [...order.slice(first, last + 1), '_isWorkerSession', ...(html.includes('function _activeSessionRowHtml(') ? ['_activeSessionRowHtml'] : [])] // an older HEAD snapshot predates the row template
    .map(name => S.extractFunctionSource(html, name, { kind: 'function', maskedSource }).text)
    .join('\n');
  S._extractedDepsCacheKey = maskedSource;
  S._extractedDepsCacheValue = extractedDeps;
  return extractedDeps;
}

function renderedSessionIds(markup) {
  return Array.from(markup.matchAll(/<div class="session-group(?: active)?" data-session-id="([^"]+)"/g))
    .map(match => match[1]);
}

// ── by_project output is byte-identical to the pre-"Computers" renderer ──────────────
// The expected strings below were captured from the BASE index.html (before the by_computer work)
// by rendering this exact fixture with a pinned clock, then pasted in verbatim.
function byProjectSnapshotFixture() {
  const loaded = loadActiveSessionRenderer();
  const FIXED = 1_800_000_000_000;
  class FixedDate extends Date { static now() { return FIXED; } }
  loaded.context.Date = FixedDate;
  const { context } = loaded;
  context.getSessionStatus = (session) => ({ cls: session.status || 'idle', text: session.status || 'Idle' });
  context.state.tabOrder = ['tools-a', 'tools-b', 'home-a', 'odd-a', 'none-a'];
  context.state.activeTab = 'home-a';
  const rows = [
    ['tools-a', 'running', '/Users/example-tester/ws/project', 0],
    ['tools-b', 'idle', '/Users/example-tester/ws/project/.claude/worktrees/branch-a', 1_000],
    ['home-a', 'waiting', '/Users/example-tester/ws/home', 2_000],
    ['odd-a', 'idle', '/Users/example-tester/ws/o"dd<b>', 3_000],
    ['none-a', 'idle', '', 4_000],
  ];
  for (const [id, status, cwd, age] of rows) {
    context.state.sessions.set(id, {
      status,
      meta: { title: id, label: id, cmd: 'codex', cwd, lastAgentOutputAt: FIXED - age },
      linkedPrompts: [],
    });
  }
  return loaded;
}

// ── Computers FILTER (rev 2: active-sessions-group-by-computer) ──────
function computerFixture() {
  const loaded = loadActiveSessionRenderer();
  const { context } = loaded;
  const now = Date.now();
  context.getSessionStatus = (session) => ({ cls: session.status || 'idle', text: session.status || 'Idle' });
  const add = (id, status, machine, machineName, age, extra = {}) => {
    context.state.sessions.set(id, {
      status,
      meta: {
        title: id, label: id, cmd: 'codex', cwd: '/Users/example-tester/ws/project', lastAgentOutputAt: now - age,
        ...(machine ? { machine, machineName } : {}), ...extra,
      },
      linkedPrompts: [],
    });
    context.state.tabOrder.push(id);
  };
  add('loc-1', 'running', '', '', 0);
  add('loc-2', 'idle', '', '', 1000);
  add('mbp-1', 'idle', 'm-laptop-a', 'Laptop A', 2000);
  add('box-a-1', 'idle', 'm-box-a', 'Box A', 3000);
  add('box-a-2', 'running', 'm-box-a', 'Box A', 4000);
  return { ...loaded, add, now };
}

// A fake #active-sort <select> that records optgroup rewrites. Option text is only ever set via new Option.
function installFakeSortSelect(context) {
  class FakeOption { constructor(text, value) { this.text = text; this.value = value; } }
  const sel = {
    value: 'by_activity', title: '', groups: [], rewrites: 0,
    classList: {
      set: new Set(),
      toggle(name, on) { if (on) this.set.add(name); else this.set.delete(name); },
      contains(name) { return this.set.has(name); },
    },
    querySelector(q) { return q.startsWith('optgroup') ? (sel.groups[0] || null) : null; },
    appendChild(g) { sel.groups.push(g); sel.rewrites += 1; return g; },
  };
  context.Option = FakeOption;
  const realGet = context.document.getElementById;
  // Chip mounts + a counter standing in for refreshRecentSearchAfterFilterChange (the Recent glue).
  sel.chipMounts = { 'active-computer-filter-chip': { innerHTML: '' }, 'recent-computer-filter-chip': { innerHTML: '' } };
  sel.recentRefreshes = 0;
  context.refreshRecentSearchAfterFilterChange = () => { sel.recentRefreshes += 1; };
  context.document.getElementById = (id) => (id === 'active-sort' ? sel : (sel.chipMounts[id] || realGet(id)));
  const realCreate = context.document.createElement;
  context.document.createElement = (tag) => {
    if (tag !== 'optgroup') return realCreate(tag);
    const g = { label: '', children: [], appendChild(o) { g.children.push(o); return o; }, remove() { sel.groups.splice(sel.groups.indexOf(g), 1); } };
    return g;
  };
  return sel;
}

// ---- Computers filter rev 3: Recent obeys the filter, and a removable chip shows it ----
function loadRecentFilterGlue(context) {
  const src = S.readDashboardClientSourceMasked(path.join(S.__dirname, '..')).source;
  const names = ['_recentSidebarFilterState', '_applyRecentSidebarFilters', 'recentSearchEmptyHtml'];
  const code = names.map(n => S.extractFunctionSource(src, n, { kind: 'function' }).text).join('\n');
  vm.runInContext(`var showEmptyOnly = false, currentProjectFilter = '', currentAgentFilter = '';\n${code}\nthis._recentSidebarFilterState = _recentSidebarFilterState; this._applyRecentSidebarFilters = _applyRecentSidebarFilters; this.recentSearchEmptyHtml = recentSearchEmptyHtml;`, context, { filename: 'index.html#recent-filter-glue' });
}
exports.loadPreFixRenderer = loadPreFixRenderer;
exports._cachedScript = _cachedScript;
exports.loadActiveSessionRenderer = loadActiveSessionRenderer;
exports._currentSourceExtractedDeps = _currentSourceExtractedDeps;
exports.renderedSessionIds = renderedSessionIds;
exports.byProjectSnapshotFixture = byProjectSnapshotFixture;
exports.computerFixture = computerFixture;
exports.installFakeSortSelect = installFakeSortSelect;
exports.loadRecentFilterGlue = loadRecentFilterGlue;
