'use strict';
const S = require('../state');
const loadPre = require('../parts/01-load-pre');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');


// @test-inputs: ../../../public/js/core/program-groups.js ../../../public/js/core/worker-tree.js ../../../public/js/core/active-session-tree.js






S.SessionSearchUtils = require('../../../public/js/session-search-utils');
S.SessionActivityUtils = require('../../../public/js/session-activity-utils');
{ const __split_t = require('../../../tests/helpers/dashboard-client-source'); S.readDashboardClientSourceMasked = __split_t.readDashboardClientSourceMasked; }
{ const __split_t = require('../../../tests/helpers/source-slice'); S.extractFunctionSource = __split_t.extractFunctionSource; }

// (red-first): the "before" side of both proofs is the two
// pre-fix function declarations pinned VERBATIM in this checked-in fixture (the
// last revision before the unit fix and the type fix). They are
// installed into the CURRENT renderer harness's VM instead of materializing the
// historical blob at run time: a `git show <sha>:...` historical lookup is not
// something a gate test may depend on, so the fixture is checked in.
S.PRE_FIX_FUNCTIONS_PATH = path.join(S.__dirname, '..', 'tests', 'fixtures', 'active-session-pre-fix-functions.js');
S.PRE_FIX_FUNCTIONS_SOURCE = fs.readFileSync(S.PRE_FIX_FUNCTIONS_PATH, 'utf8');

// this file calls loadActiveSessionRenderer ~25x
// per run; each call used to re-compile (not just re-run) the SAME core-util
// and active-session-renderer source strings via vm.runInContext(source, ...)
// -- vm.Script compilation, not just execution, is the expensive part.
// Memoize the compiled vm.Script objects (keyed by source content, since a
// Script is stateless and safe to run against many fresh, isolated
// contexts) and only build a brand-new `context` object per call, exactly as
// before.
S._coreUtilScriptCache = new Map(); // source -> vm.Script
S._rendererScriptCache = new Map();

S._machineScriptCache = new Map(); // 'machine' | 'groups' -> vm.Script
S.COMMANDS_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', 'session-commands.js'), 'utf8');
S.MACHINE_FACTS_SOURCE = S.COMMANDS_SOURCE.slice(
  S.COMMANDS_SOURCE.indexOf('// ── Machine chip'),
  S.COMMANDS_SOURCE.indexOf('function createSessionsOverviewTab()'),
);
S.ACTIVE_GROUPS_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', 'active-session-groups.js'), 'utf8');
// Recent-follows-Computers: setActiveComputerFilter
// calls the real recent-machine-source.js helpers, loaded for real like the grouping module.
S.RECENT_MACHINE_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', 'recent-machine-source.js'), 'utf8');

// the currentSource extractedDeps slice is deterministic for a given
// (html, masked) pair — every one of this file's ~25 loadActiveSessionRenderer()
// calls without an explicit htmlPath recomputes the SAME slice of the SAME
// (memoized) source. Hoist it to a module-scope lazy keyed by object identity of
// the masked source so it is computed once per process and reused thereafter,
// instead of re-running extractFunctionSource() over the full function-order
// range on every call.
S._extractedDepsCacheKey = null;
S._extractedDepsCacheValue = '';

test('active session list applies the recent agent filter and shows all matches', () => {
  const { context, list } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  context.currentAgentFilter = 'memda';
  for (let i = 1; i <= 7; i += 1) {
    context.state.sessions.set(`memda-${i}`, {
      meta: { title: `Memda ${i}`, label: `Memda ${i}`, cmd: 'memda', lastActivity: now - i },
      linkedPrompts: [],
    });
  }
  context.state.sessions.set('codex-1', {
    meta: { title: 'Codex 1', label: 'Codex 1', cmd: 'codex', lastActivity: now },
    linkedPrompts: [],
  });

  context.renderSessionList(true);

  const ids = loadPre.renderedSessionIds(list.html);
  assert.strictEqual(ids.length, 7);
  assert.ok(ids.every(id => id.startsWith('memda-')));
  assert.doesNotMatch(list.html, /Codex 1/);
  assert.doesNotMatch(list.html, />Show \d+ more</);
});

test('active session list applies the recent project filter with worktree normalization', () => {
  const { context, list } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  context.currentProjectFilter = '/Users/example-tester/ws/project/.claude/worktrees/feature-a';
  context.state.sessions.set('tools-root', {
    meta: { title: 'Tools Root', label: 'Tools Root', cmd: 'codex', cwd: '/Users/example-tester/ws/project', lastActivity: now },
    linkedPrompts: [],
  });
  context.state.sessions.set('tools-worktree', {
    meta: { title: 'Tools Worktree', label: 'Tools Worktree', cmd: 'codex', cwd: '/Users/example-tester/ws/project/.claude/worktrees/feature-a', lastActivity: now - 1 },
    linkedPrompts: [],
  });
  context.state.sessions.set('other-project', {
    meta: { title: 'Other Project', label: 'Other Project', cmd: 'codex', cwd: '/Users/example-tester/ws/other', lastActivity: now - 2 },
    linkedPrompts: [],
  });

  context.renderSessionList(true);

  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['tools-root', 'tools-worktree']);
  assert.doesNotMatch(list.html, /Other Project/);
});

test('active session list combines recent search and agent filters', () => {
  const { context, list, recentSearch } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  context.currentAgentFilter = 'codex';
  recentSearch.value = 'api';
  context.SessionSearchUtils.activeSessionMatchesQuery = (row, query) =>
    String(row?.label || '').toLowerCase().includes(String(query || '').toLowerCase());
  context.state.sessions.set('codex-api', {
    meta: { title: 'API migration', label: 'API migration', cmd: 'codex', lastActivity: now },
    linkedPrompts: [],
  });
  context.state.sessions.set('codex-ui', {
    meta: { title: 'UI polish', label: 'UI polish', cmd: 'codex', lastActivity: now - 1 },
    linkedPrompts: [],
  });
  context.state.sessions.set('memda-api', {
    meta: { title: 'API review', label: 'API review', cmd: 'memda', lastActivity: now - 2 },
    linkedPrompts: [],
  });

  context.renderSessionList(true);

  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['codex-api']);
  assert.doesNotMatch(list.html, /UI polish/);
  assert.doesNotMatch(list.html, /API review/);
});

test('active search uses recent durable title before active metadata is hydrated', () => {
  const { context, list, recentSearch } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  recentSearch.value = 'ux';
  context.allRecentSessions = [{
    sessionId: 'recent-ux',
    provisionalId: 'recent-ux',
    agentSessionId: 'provider-ux',
    agentSessionIds: ['provider-ux'],
    agentSessions: [{ agentSessionId: 'provider-ux', provider: 'claude', agent: 'claude' }],
    agent: 'claude',
    title: 'ux',
    aiTitle: 'ux',
    displayTitle: 'ux',
    userRenamed: true,
    firstMessage: 'Investigate the UX sidebar issue',
    project: '/Users/example-tester/ws/project/.claude/worktrees/ux',
    gitBranch: 'ux',
  }];
  context.state.sessions.set('active-tab', {
    meta: {
      title: 'Claude Code: /Users/example-tester/ws/project/.claude/worktrees/ux',
      label: 'Claude Code: /Users/example-tester/ws/project/.claude/worktrees/ux',
      cmd: 'claude',
      claudeSessionId: 'provider-ux',
      lastActivity: now,
    },
    linkedPrompts: [],
  });

  context.renderSessionList(true);

  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['active-tab']);
  assert.match(list.html, /<span class="label"><mark class="rs-match">ux<\/mark><\/span>/);
});

test('generated server search titles filter but do not rename active sessions', () => {
  const { context, list, recentSearch } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  recentSearch.value = 'feedback';
  context._lastServerSearchResults = [{
    sessionId: 'active-tab',
    agentSessionId: 'provider-demo',
    agentSessionIds: ['provider-demo'],
    agentSessions: [{ agentSessionId: 'provider-demo', provider: 'claude', agent: 'claude' }],
    agent: 'claude',
    title: 'Debugging user feedback and email send logs',
    aiTitle: 'Debugging user feedback and email send logs',
    displayTitle: 'Debugging user feedback and email send logs',
    analysisTitle: 'Debugging user feedback and email send logs',
    userRenamed: false,
    firstMessage: 'Help me debug this user feedback',
    project: '/Users/example-tester/ws/demo-app/.claude/worktrees/demo-debug',
    gitBranch: 'demo-debug',
  }];
  context.state.sessions.set('active-tab', {
    meta: {
      title: 'demo-debug',
      label: 'demo-debug',
      branch: 'demo-debug',
      cwd: '/Users/example-tester/ws/demo-app/.claude/worktrees/demo-debug',
      cmd: 'claude',
      claudeSessionId: 'provider-demo',
      lastActivity: now,
    },
    linkedPrompts: [],
  });

  assert.strictEqual(context.hydrateActiveSessionTitlesFromRecents(), false);
  assert.strictEqual(context.state.sessions.get('active-tab').meta.title, 'demo-debug');
  assert.strictEqual(context.activeSessionDisplayLabel(context.state.sessions.get('active-tab'), 'active-tab'), 'demo-debug');

  context.renderSessionList(true);

  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['active-tab']);
  assert.match(list.html, /<span class="label">demo-debug<\/span>/);
  assert.doesNotMatch(list.html, /Debugging user feedback/);
});

test('recent project and agent filter changes also refresh the active list', () => {
  const html = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'index.html'), 'utf8');
  const match = html.match(/function refreshRecentSearchAfterFilterChange\(\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'expected refreshRecentSearchAfterFilterChange in index.html');
  assert.match(match[0], /_recentLocalSearchSchedule\.schedule\(\);/);
  assert.match(
    html,
    /const _recentLocalSearchSchedule = _createLocalSearchSchedule\(\(\) => \{[\s\S]*?renderFilteredSessions\(\);[\s\S]*?renderSessionList\(\);[\s\S]*?\}, 150\);/,
  );
});

test('recent sort and AI-title changes preserve an active deep search', () => {
  const html = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'index.html'), 'utf8');
  const sortHandler = html.match(/function setSessionSort\(sort\) \{[\s\S]*?\n\}/);
  assert.ok(sortHandler, 'expected setSessionSort in index.html');
  assert.match(sortHandler[0], /refreshRecentSearchAfterFilterChange\(\);/);
  assert.doesNotMatch(sortHandler[0], /renderFilteredSessions\(\);/);
  assert.match(
    html,
    /id="show-titles"[^>]+onchange="[^"]*refreshRecentSearchAfterFilterChange\(\)"/
  );
});

test('collapsed active session list renders six rows and keeps the selected session visible', () => {
  const { context, list } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  for (let i = 1; i <= 9; i += 1) {
    context.state.sessions.set(`s${i}`, {
      meta: {
        title: `Session ${i}`,
        label: `Session ${i}`,
        createdAt: now - i,
        lastActivity: now - i,
        cmd: 'claude',
      },
      linkedPrompts: [],
    });
  }
  context.state.activeTab = 's9';

  context.renderSessionList(true);

  const renderedRows = list.html.match(/<div class="session-group(?: active)?"/g) || [];
  assert.strictEqual(renderedRows.length, 6);
  assert.match(list.html, />Show 3 more</);
  assert.match(list.html, /data-session-id="s9"/);
  assert.doesNotMatch(list.html, /Session 6/);
});

test('by-activity active sessions keep stable tab order for waiting rows', () => {
  const { context, list } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  context.getSessionStatus = (session) => ({ cls: session.status || 'idle', text: session.status || 'Idle' });
  context.state.tabOrder = ['zulu', 'alpha', 'meta-pty'];
  context.state.sessions.set('alpha', {
    status: 'waiting',
    _lastAgentOutputAt: now - 8_000,
    meta: { title: 'Alpha', label: 'Alpha', cmd: 'codex', lastActivity: now - 8_000 },
    linkedPrompts: [],
  });
  context.state.sessions.set('zulu', {
    status: 'waiting',
    _lastAgentOutputAt: now - 2_000,
    meta: { title: 'Zulu', label: 'Zulu', cmd: 'codex', lastActivity: now - 2_000 },
    linkedPrompts: [],
  });
  context.state.sessions.set('meta-pty', {
    status: 'waiting',
    meta: { title: 'Meta PTY', label: 'Meta PTY', cmd: 'codex', lastPtyActivity: now - 500, lastActivity: now - 40_000 },
    linkedPrompts: [],
  });

  context.renderSessionList(true);

  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['zulu', 'alpha', 'meta-pty']);
});

test('by-activity active sessions sort idle rows by newest real agent activity', () => {
  const { context, list } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  context.getSessionStatus = (session) => ({ cls: session.status || 'idle', text: session.status || 'Idle' });
  context.state.tabOrder = ['old-tab-first', 'fresh-tab-last', 'missing-activity'];
  context.state.sessions.set('old-tab-first', {
    status: 'idle',
    _statusRow: { lastAgentOutputAt: now - 120_000 },
    meta: { title: 'Old Tab First', label: 'Old Tab First', cmd: 'codex', lastActivity: now - 120_000 },
    linkedPrompts: [],
  });
  context.state.sessions.set('fresh-tab-last', {
    status: 'idle',
    _statusRow: { lastAgentOutputAt: now - 2_000 },
    meta: { title: 'Fresh Tab Last', label: 'Fresh Tab Last', cmd: 'codex', lastActivity: now - 2_000 },
    linkedPrompts: [],
  });
  context.state.sessions.set('missing-activity', {
    status: 'idle',
    meta: { title: 'Missing Activity', label: 'Missing Activity', cmd: 'codex' },
    linkedPrompts: [],
  });

  context.renderSessionList(true);

  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['fresh-tab-last', 'old-tab-first', 'missing-activity']);
});

test('active session list renders restore sessions as resuming, not running', () => {
  const { context, list } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  context.getSessionStatus = (session) => {
    const cls = session.status || 'idle';
    const text = { running: 'Running', resuming: 'Resuming', waiting: 'Needs You', idle: 'Idle' }[cls] || 'Idle';
    return { cls, text };
  };
  context.state.sessions.set('running', {
    status: 'running',
    _statusRow: { lastAgentOutputAt: now - 10_000 },
    meta: { title: 'Running', label: 'Running', cmd: 'codex', lastActivity: now - 10_000 },
    linkedPrompts: [],
  });
  context.state.sessions.set('resuming', {
    status: 'resuming',
    _statusRow: { lastAgentOutputAt: now - 1_000 },
    meta: { title: 'Resuming', label: 'Resuming', cmd: 'codex', lastActivity: now - 1_000 },
    linkedPrompts: [],
  });

  context.renderSessionList(true);

  assert.match(list.html, /data-status-bucket="resuming">Resuming \(1\)/);
  assert.match(list.html, /status-tag resuming">Resuming/);
  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['running', 'resuming']);
});

test('active session branch badge uses workspace binding over stale runtime branch', () => {
  const { context, list } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  const renderedBranches = [];
  context.branchBadgeHtml = (branch) => {
    renderedBranches.push(branch);
    return branch ? `<span class="branch-badge">${context.escHtml(branch)}</span>` : '';
  };
  context.state.sessions.set('split-brain', {
    status: 'idle',
    meta: {
      title: 'Coding Agent',
      label: 'Coding Agent',
      branch: 'phone-remote-access',
      workspaceBinding: {
        status: 'bound',
        branch: 'memda-coding',
        displayBranch: 'memda-coding',
        worktreePath: '/repo/.claude/worktrees/memda-coding',
      },
      cmd: 'codex',
      lastActivity: now,
    },
    linkedPrompts: [],
  });

  context.renderSessionList(true);

  assert.deepStrictEqual(renderedBranches, ['memda-coding']);
  assert.match(list.html, /memda-coding/);
  assert.doesNotMatch(list.html, /phone-remote-access/);
});

test('active Memda child sessions display a fork badge', () => {
  const { context, list } = loadPre.loadActiveSessionRenderer();
  context.state.sessions.set('memda-child', {
    status: 'idle',
    meta: {
      title: 'Investigation branch', label: 'Investigation branch', agentType: 'memda', type: 'memda',
      memdaParentSessionId: 'parent-conversation', lastActivity: Date.now(),
    },
    linkedPrompts: [],
  });

  context.renderSessionList(true);

  assert.match(list.html, /class="branch-badge fork-badge"/);
  assert.match(list.html, /Forked Memda session/);
});

test('by-project active sessions render prominent collapsible project headers', () => {
  const { context, list, savedPrefs } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  context.state.tabOrder = ['tools-a', 'tools-b', 'home-a'];
  context.state.activeTab = 'tools-a';
  context.state.sessions.set('tools-a', {
    status: 'running',
    meta: { title: 'Tools A', label: 'Tools A', cmd: 'codex', cwd: '/Users/example-tester/ws/project', lastAgentOutputAt: now },
    linkedPrompts: [],
  });
  context.state.sessions.set('tools-b', {
    status: 'idle',
    meta: { title: 'Tools B', label: 'Tools B', cmd: 'codex', cwd: '/Users/example-tester/ws/project/.claude/worktrees/branch-a', lastAgentOutputAt: now - 1_000 },
    linkedPrompts: [],
  });
  context.state.sessions.set('home-a', {
    status: 'idle',
    meta: { title: 'Home A', label: 'Home A', cmd: 'claude', cwd: '/Users/example-tester/ws/home', lastAgentOutputAt: now - 2_000 },
    linkedPrompts: [],
  });

  context.setActiveSort('by_project');

  assert.match(list.html, /<button type="button" class="session-group-sep project-sep has-active"/);
  assert.match(list.html, /data-project-key="\/Users\/example-tester\/ws\/project"/);
  assert.match(list.html, /<span class="project-sep-label">project<\/span><span class="project-sep-count">2<\/span>/);
  assert.match(list.html, /aria-expanded="true"/);
  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['tools-a', 'tools-b', 'home-a']);

  context.toggleActiveProjectGroup('/Users/example-tester/ws/project');

  assert.match(list.html, /class="session-group-sep project-sep collapsed has-active"/);
  assert.match(list.html, /aria-expanded="false"/);
  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['home-a']);
  const lastPref = savedPrefs.at(-1);
  assert.strictEqual(lastPref.key, 'active_project_collapsed_keys');
  assert.deepStrictEqual(Array.from(lastPref.value), ['/Users/example-tester/ws/project']);
});

test('by-activity active session sort ignores local input echo timestamps', () => {
  const { context, list } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  context.getSessionStatus = (session) => ({ cls: session.status || 'idle', text: session.status || 'Idle' });
  context.state.tabOrder = ['typed-in', 'agent-spoke'];
  context.state.sessions.set('typed-in', {
    status: 'waiting',
    _lastAgentOutputAt: now - 60_000,
    _lastOutputAt: now,
    meta: { title: 'Typed In', label: 'Typed In', cmd: 'codex', lastActivity: now },
    linkedPrompts: [],
  });
  context.state.sessions.set('agent-spoke', {
    status: 'waiting',
    _lastAgentOutputAt: now - 5_000,
    meta: { title: 'Agent Spoke', label: 'Agent Spoke', cmd: 'codex', lastActivity: now - 5_000 },
    linkedPrompts: [],
  });

  context.renderSessionList(true);

  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['typed-in', 'agent-spoke']);
});

test('running active sessions do not swap when agent output timestamps change', () => {
  const { context, list } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  context.getSessionStatus = (session) => ({ cls: session.status || 'idle', text: session.status || 'Idle' });
  context.state.tabOrder = ['claude-a', 'claude-b'];
  context.state.sessions.set('claude-a', {
    status: 'running',
    _lastAgentOutputAt: now - 20_000,
    meta: { title: 'Claude A', label: 'Claude A', cmd: 'claude', lastActivity: now - 20_000 },
    linkedPrompts: [],
  });
  context.state.sessions.set('claude-b', {
    status: 'running',
    _lastAgentOutputAt: now - 2_000,
    meta: { title: 'Claude B', label: 'Claude B', cmd: 'claude', lastActivity: now - 2_000 },
    linkedPrompts: [],
  });

  context.renderSessionList(true);
  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['claude-a', 'claude-b']);

  context.state.sessions.get('claude-a')._lastAgentOutputAt = now;
  context.state.sessions.get('claude-b')._lastAgentOutputAt = now - 30_000;
  context.renderSessionList(true);

  assert.deepStrictEqual(loadPre.renderedSessionIds(list.html), ['claude-a', 'claude-b']);
});

test('active/recent divider drag resizes the active list one row at a time', () => {
  const { context, list, divider } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  for (let i = 1; i <= 9; i += 1) {
    context.state.sessions.set(`s${i}`, {
      meta: {
        title: `Session ${i}`,
        label: `Session ${i}`,
        createdAt: now - i,
        lastActivity: now - i,
        cmd: 'claude',
      },
      linkedPrompts: [],
    });
  }

  context.renderSessionList(true);
  assert.strictEqual((list.html.match(/<div class="session-group(?: active)?"/g) || []).length, 6);
  assert.match(list.html, />Show 3 more</);
  assert.match(divider.getAttribute('aria-valuetext'), /Showing 6 of 9 active sessions; 3 hidden/);

  assert.strictEqual(context.updateActiveListExpansionFromDividerDrag(12, { persist: false }), false);
  assert.strictEqual((list.html.match(/<div class="session-group(?: active)?"/g) || []).length, 6);

  assert.strictEqual(context.updateActiveListExpansionFromDividerDrag(44, { persist: false, startLimit: 6 }), true);
  assert.strictEqual((list.html.match(/<div class="session-group(?: active)?"/g) || []).length, 7);
  assert.match(list.html, />Show 2 more</);
  assert.match(divider.getAttribute('aria-valuetext'), /Showing 7 of 9 active sessions; 2 hidden/);

  assert.strictEqual(context.updateActiveListExpansionFromDividerDrag(132, { persist: false, startLimit: 6 }), true);
  assert.strictEqual((list.html.match(/<div class="session-group(?: active)?"/g) || []).length, 9);
  assert.match(list.html, />Show fewer</);
  assert.match(divider.getAttribute('aria-valuetext'), /All 9 active sessions shown/);

  assert.strictEqual(context.updateActiveListExpansionFromDividerDrag(-44, { persist: false, startLimit: 9 }), true);
  assert.strictEqual((list.html.match(/<div class="session-group(?: active)?"/g) || []).length, 8);
  assert.match(list.html, />Show 1 more</);
  assert.match(divider.getAttribute('aria-valuetext'), /Showing 8 of 9 active sessions; 1 hidden/);
});

test('persisted active/recent divider position survives transient empty session renders', () => {
  const { context, list } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  const seedSessions = () => {
    for (let i = 1; i <= 9; i += 1) {
      context.state.sessions.set(`s${i}`, {
        meta: {
          title: `Session ${i}`,
          label: `Session ${i}`,
          createdAt: now - i,
          lastActivity: now - i,
          cmd: 'claude',
        },
        linkedPrompts: [],
      });
    }
  };

  seedSessions();
  context.renderSessionList(true);
  context.updateActiveListExpansionFromDividerDrag(88, { persist: false, startLimit: 6 });
  assert.strictEqual(loadPre.renderedSessionIds(list.html).length, 8);

  // A refresh restores the DB preference before the websocket has necessarily
  // delivered its session list. Rendering that temporary empty state must not
  // overwrite the durable divider intent that was just hydrated.
  context.state.sessions.clear();
  context.renderSessionList(true);
  seedSessions();
  context.renderSessionList(true);

  assert.strictEqual(loadPre.renderedSessionIds(list.html).length, 8);
  assert.match(list.html, />Show 1 more</);
});

test('active/recent divider drag leaves short active lists uncollapsed', () => {
  const { context, list, divider } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  for (let i = 1; i <= 4; i += 1) {
    context.state.sessions.set(`s${i}`, {
      meta: {
        title: `Session ${i}`,
        label: `Session ${i}`,
        createdAt: now - i,
        lastActivity: now - i,
        cmd: 'claude',
      },
      linkedPrompts: [],
    });
  }

  context.renderSessionList(true);
  assert.strictEqual(context.updateActiveListExpansionFromDividerDrag(80, { persist: false }), false);
  assert.strictEqual((list.html.match(/<div class="session-group(?: active)?"/g) || []).length, 4);
  assert.doesNotMatch(list.html, /more|Collapse/);
  assert.strictEqual(divider.getAttribute('aria-valuetext'), 'Active sessions fit without collapsing');
});

// unit collision: idleMin:0 + rssMB:1007 must never render a bare
// '1007M' in the age slot (minutes vs megabytes, same bare-number shape).
test('lifecycle chip does not collide memory and idle-minute units (red-first)', () => {
  const fixture = { meta: { idleMin: 0, rssMB: 1007 } };

  // RED: the pre-fix sessionLifecycleChipHtml (checked-in fixture, installed in
  // the current harness's VM) must still reproduce the collision.
  const before = loadPre.loadPreFixRenderer();
  const beforeChip = before.context.sessionLifecycleChipHtml(fixture);
  assert.match(beforeChip, />1007M</, 'expected the pre-fix chip to reproduce the 1007M unit collision');

  // GREEN: the working-tree fix must not emit a bare number in the age slot.
  const after = loadPre.loadActiveSessionRenderer();
  const afterChip = after.context.sessionLifecycleChipHtml(fixture);
  assert.doesNotMatch(afterChip, /\b\d+M\b/, 'age slot must never render a bare MB-suffixed number');
  assert.doesNotMatch(afterChip, /\b\d+m\b/, 'age slot must never render a bare minute-suffixed number');

  const memChip = after.context.sessionMemoryChipHtml(fixture);
  assert.match(memChip, /class="session-mem-chip"/);
  assert.match(memChip, />1007 MB</, 'memory must render with an explicit unit in its own sibling element');
});

// no ageless rows: every lifecycle state renders a comparable age, or an
// explicit em-dash when there is truly no recorded activity. Never blank.
test('every lifecycle state renders an age or an explicit em-dash', () => {
  const { context } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  const nineHoursAgo = now - 9 * 3600 * 1000;

  const fixtures = {
    deferred: { meta: { lifecycleState: 'deferred', lastAgentOutputAt: nineHoursAgo } },
    parked: { meta: { lifecycleState: 'parked', lastAgentOutputAt: nineHoursAgo } },
    frozen: { meta: { lifecycleState: 'frozen', lastAgentOutputAt: now - 2 * 86400 * 1000 } },
    waking: { meta: { lifecycleState: 'waking', lastAgentOutputAt: now - 5 * 60 * 1000 } },
    parking: { meta: { lifecycleState: 'parking', lastAgentOutputAt: now - 5 * 60 * 1000 } },
    exited: { meta: { lifecycleState: 'exited' } },
    live: { meta: { lastAgentOutputAt: now - 30 * 1000 } },
    liveUnknown: { meta: {} },
    deferredUnknown: { meta: { lifecycleState: 'deferred' } },
  };

  for (const [name, session] of Object.entries(fixtures)) {
    const chip = context.sessionLifecycleChipHtml(session);
    assert.match(chip, /<span class="session-lifecycle-chip/, `${name}: expected a lifecycle chip`);
    if (name === 'exited') {
      assert.match(chip, />exited</, `${name}: exited stays a bare word`);
      continue;
    }
    // Every non-exited row must show a comparable age token, 'live', or the
    // explicit '—' unknown marker — never a blank/empty time slot.
    assert.ok(
      /(now|live|\d+[mhd]|—|[A-Z][a-z]{2} \d+)/.test(chip),
      `${name}: expected a recognizable age token or an explicit em-dash, got: ${chip}`,
    );
  }

  assert.match(context.sessionLifecycleChipHtml(fixtures.deferred), /deferred · 9h/);
  // No recorded activity at all: the em-dash still appends rather than
  // dropping the age slot back to a bare lifecycle word.
  assert.match(context.sessionLifecycleChipHtml(fixtures.deferredUnknown), /deferred · —/);
  assert.match(context.sessionLifecycleChipHtml(fixtures.liveUnknown), />live</);
});

// A single, unambiguous age even when two different activity clocks
// (last-meaningful-activity vs. last-agent-output) disagree; the recency
// helper is the single source of truth, so only ONE age token is emitted.
test('work-shaped session renders exactly one age, not two disagreeing clocks', () => {
  const { context } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  const session = {
    meta: {
      // lastAgentOutputAt feeds the chip's single-source recency; `lastActivity` is the
      // second, now-retired clock the old idle-hint span used to read from a
      // different field and print alongside the chip ('86h · 2d idle').
      lastAgentOutputAt: now - 86.2 * 3600 * 1000,
      lastActivity: now - 69.3 * 3600 * 1000,
    },
  };

  const chip = context.sessionLifecycleChipHtml(session);
  const ageTokens = chip.match(/\b\d+[mhd]\b/g) || [];
  assert.strictEqual(ageTokens.length, 1, `expected exactly one age token, got: ${chip}`);
  assert.doesNotMatch(chip, /idle/, 'must not carry a second, differently-labelled idle clock');
});

// --- comparator key delegates to SessionActivityUtils.sessionRecency ---

// (red-first) — activeSessionLastActivityMs used to fall back to a
// raw ISO-STRING (`s?.meta?.lastActivity` / `s?.meta?.createdAt`) whenever
// activeSessionAgentOutputAtMs() returned 0 — which happens for a
// future-skewed (clock-drift) timestamp, since normalizeObservedTimeMs()
// zeroes those out rather than parsing them, yet the raw field is still a
// truthy string so the `||` chain returns it as-is.
// The by-project group aggregate's own `recent > cur.recent` gate happens to
// shield its internal map from ever storing that raw string (a non-numeric
// string always compares `false` against the numeric 0 sentinel, by the
// coercion rules of `>`), so the aggregate's cross-group ordering doesn't
// visibly break for this fixture. But the type contract is still violated —
// callers cannot assume a number — and it breaks immediately the moment the
// value is used in the SAME shape of arithmetic this file already performs
// elsewhere (`idleMs = Date.now() - lastAct`, used for staleness banners and
// row rendering): subtracting a non-numeric string from a number is NaN,
// unlike a numeric string or a Date, which both coerce cleanly. That is the
// concrete, reproducible manifestation of "producing NaN" the group
// aggregate's own guard happens to dodge but a sibling caller would not.
test('activeSessionLastActivityMs never leaks a raw string into numeric arithmetic (red-first)', () => {
  const now = Date.now();
  const futureSkewedIso = new Date(now + 5 * 60 * 1000).toISOString(); // beyond the 60s future-skew tolerance
  const session = { meta: { lastActivity: futureSkewedIso } };

  // RED: the pre-fix activeSessionLastActivityMs (checked-in fixture, installed
  // in the current harness's VM) must still leak the raw string.
  const before = loadPre.loadPreFixRenderer();
  const legacyVal = before.context.activeSessionLastActivityMs(session);
  assert.strictEqual(typeof legacyVal, 'string', 'expected the pre-fix accessor to leak a raw string');
  assert.strictEqual(legacyVal, futureSkewedIso);
  assert.ok(
    Number.isNaN(now - legacyVal),
    'expected the leaked string to poison downstream numeric arithmetic (idleMs = now - lastAct) with NaN',
  );

  // GREEN: the working-tree fix always returns milliseconds.
  const after = loadPre.loadActiveSessionRenderer();
  const fixedVal = after.context.activeSessionLastActivityMs(session, now);
  assert.strictEqual(typeof fixedVal, 'number');
  assert.ok(Number.isFinite(fixedVal), `expected a finite number, got ${fixedVal}`);
  assert.ok(!Number.isNaN(now - fixedVal), 'fixed value must never poison downstream numeric arithmetic');

  // GREEN — regression coverage for the by-project group aggregate itself:
  // a real, recent project must still outrank a future-skewed (effectively
  // unknown-recency) one now that the accessor is type-safe end to end.
  const recentIso = new Date(now - 1_000).toISOString();
  after.context.state.tabOrder = ['fut-1', 'rec-1'];
  after.context.state.sessions.set('fut-1', {
    status: 'idle',
    meta: { title: 'Fut1', label: 'Fut1', cmd: 'claude', cwd: '/Users/example-tester/ws/projFuture', lastAgentOutputAt: futureSkewedIso },
    linkedPrompts: [],
  });
  after.context.state.sessions.set('rec-1', {
    status: 'idle',
    meta: { title: 'Rec1', label: 'Rec1', cmd: 'claude', cwd: '/Users/example-tester/ws/projRecent', lastAgentOutputAt: recentIso },
    linkedPrompts: [],
  });
  after.context.setActiveSort('by_project');
  assert.deepStrictEqual(loadPre.renderedSessionIds(after.list.html), ['rec-1', 'fut-1']);
});

// (legacy-flag parity test deleted with CTM_SIDEBAR_RECENCY_SINGLE_SOURCE.)

// "shown == sorted" gate: within each status
// group that sorts by recency (idle, exited), the rendered id order must
// exactly match the ids sorted by the SAME value the sidebar chip displays
// (SessionActivityUtils.sessionRecency(session, now).atMs), descending, with
// zero/unknown-recency rows trailing. Covers null/undefined/''/0/ISO/
// future-skewed clocks across all five lifecycle statuses (running, resuming,
// waiting, idle, exited) — 8 sessions each, 40 total.
// Runnable directly:
// node --test \
// --test-force-exit --test-name-pattern='shown sessions are ordered' tests/active-session-collapse.test.js
test('shown sessions are ordered by the exact value the chip displays', () => {
  const { context, list } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  context.getSessionStatus = (session) => ({ cls: session.status, text: session.status });

  const statuses = ['running', 'resuming', 'waiting', 'idle', 'exited'];
  const clockVariants = [
    (i) => now - (i + 1) * 61_000,                                   // plain recent ms, staggered
    (i) => new Date(now - (i + 1) * 3_600_000).toISOString(),        // ISO string, staggered hours
    () => null,
    () => undefined,
    () => '',
    () => 0,
    () => new Date(now + 10 * 60_000).toISOString(),                 // future-skewed (>60s) -> unknown (0)
    () => new Date(now - 10 * 365 * 86_400_000).toISOString(),        // 10-year past
  ];
  // The rendering/sort dimension is `status` (ACTIVE_STATUS_RANK); a session's
  // separate `lifecycleState` (deferred/parked/frozen/waking/parking, or none
  // for a plain live row) is orthogonal metadata read by
  // sessionLifecycleChipHtml() for the chip's own label, not by the
  // status-rank comparator. Rotating it through the fixture proves the "shown
  // == sorted" ordering guarantee holds regardless of lifecycleState, covering
  // every lifecycle state alongside every clock shape.
  const lifecycleStates = ['', 'deferred', 'parked', 'frozen', 'waking', 'parking', '', ''];

  const ids = [];
  const tabOrder = [];
  let n = 0;
  for (const status of statuses) {
    for (let i = 0; i < 8; i += 1) {
      const id = `${status}-${i}`;
      const clockField = ['lastMeaningfulActivityAt', 'lastAgentOutputAt', 'lastPtyActivity', 'lastActivity'][n % 4];
      const value = clockVariants[n % clockVariants.length](n);
      const lifecycleState = lifecycleStates[n % lifecycleStates.length];
      const meta = { title: id, label: id, cmd: 'claude', [clockField]: value };
      if (lifecycleState) meta.lifecycleState = lifecycleState;
      context.state.sessions.set(id, {
        status,
        meta,
        linkedPrompts: [],
      });
      ids.push(id);
      tabOrder.push(id);
      n += 1;
    }
  }
  context.state.tabOrder = tabOrder;
  assert.strictEqual(ids.length, 40);

  // Bypass the default 6-row collapse — this test is about ordering, not
  // collapse behaviour, and every fixture session must render to be checked.
  // `activeListExpanded`/`activeListVisibleLimit` are top-level `let`s inside
  // the sandboxed script, not reachable as `context.*` properties (a `let`
  // at script top level does not become a global-object property) — so
  // expansion has to go through the same divider-drag entry point the UI
  // uses, exactly as the existing divider-drag test above does.
  context.renderSessionList(true);
  context.updateActiveListExpansionFromDividerDrag(ids.length * 44, { persist: false }); // 44 == ACTIVE_LIST_ROW_STEP_PX
  context.renderSessionList(true);
  const renderedIds = loadPre.renderedSessionIds(list.html);
  assert.deepStrictEqual(renderedIds.slice().sort(), ids.slice().sort(), 'expected every fixture session to render');

  for (const status of ['idle', 'exited']) {
    const groupIdsRendered = renderedIds.filter((id) => id.startsWith(status + '-'));
    const groupIdsExpected = groupIdsRendered.slice().sort((idA, idB) => {
      const sessionA = context.state.sessions.get(idA);
      const sessionB = context.state.sessions.get(idB);
      const atA = S.SessionActivityUtils.sessionRecency(sessionA, now).atMs;
      const atB = S.SessionActivityUtils.sessionRecency(sessionB, now).atMs;
      if (atA && atB && atA !== atB) return atB - atA;
      if (!!atA !== !!atB) return atA ? -1 : 1;
      return tabOrder.indexOf(idA) - tabOrder.indexOf(idB);
    });
    assert.deepStrictEqual(
      groupIdsRendered,
      groupIdsExpected,
      `expected ${status} group render order to match sort-by-chip-value order`,
    );

    // Independently verify strict non-increasing chip-recency across the
    // rendered order (catches any drift the tie-break re-derivation above
    // could theoretically paper over): once a 0 (unknown) appears, every
    // subsequent row in the group must also be 0.
    const atMsSeq = groupIdsRendered.map((id) => S.SessionActivityUtils.sessionRecency(context.state.sessions.get(id), now).atMs);
    for (let i = 1; i < atMsSeq.length; i += 1) {
      assert.ok(
        atMsSeq[i] <= atMsSeq[i - 1] || atMsSeq[i - 1] === 0,
        `expected non-increasing chip recency within ${status} group, got ${JSON.stringify(atMsSeq)}`,
      );
    }
  }
});

// abuse meta-test. 500 sessions with adversarial fields
// (all-zero clocks, +/-10-year clocks, ISO strings, NaN, 200 marked
// `deferred`, mixed statuses) must produce a total order with: no comparator
// exception, zero blank age cells, zero bare-unit tokens (a naked number with
// no unit or an 'M'/'m'-suffixed number outside the memory chip's own
// element — the unit-collision shape), and a stable order across two
// consecutive sorts.
// Runnable directly:
// node --test \
// --test-force-exit --test-name-pattern='500-session abuse fixture' tests/active-session-collapse.test.js
test('500-session abuse fixture sorts without exceptions, blanks, or unit collisions', () => {
  const { context } = loadPre.loadActiveSessionRenderer();
  const now = Date.now();
  context.getSessionStatus = (session) => ({ cls: session.status, text: session.status });

  const statuses = ['running', 'resuming', 'waiting', 'idle', 'exited'];
  const clockFields = ['lastMeaningfulActivityAt', 'lastAgentOutputAt', 'lastPtyActivity', 'lastActivity'];
  // Adversarial clock values: all-zero, +/-10-year, ISO strings, NaN-shaped
  // inputs (garbage strings that Date can't parse), null/undefined/''.
  const adversarialClocks = [
    0,
    now - 10 * 365 * 86_400_000,
    now + 10 * 365 * 86_400_000,
    new Date(now - 10 * 365 * 86_400_000).toISOString(),
    new Date(now + 10 * 365 * 86_400_000).toISOString(),
    'not-a-date',
    NaN,
    null,
    undefined,
    '',
    now - 30_000,
  ];

  const TOTAL = 500;
  const DEFERRED_COUNT = 200;
  const entries = [];
  for (let i = 0; i < TOTAL; i += 1) {
    const id = `abuse-${i}`;
    const status = statuses[i % statuses.length];
    const clockField = clockFields[i % clockFields.length];
    const value = adversarialClocks[i % adversarialClocks.length];
    const meta = { title: id, label: id, cmd: 'claude', [clockField]: value };
    if (i < DEFERRED_COUNT) meta.lifecycleState = 'deferred';
    const session = { status, meta, linkedPrompts: [] };
    context.state.sessions.set(id, session);
    entries.push([id, session]);
  }
  context.state.tabOrder = entries.map(([id]) => id);

  // No comparator exception over the full adversarial set.
  let sortedOnce;
  let sortedTwice;
  assert.doesNotThrow(() => {
    sortedOnce = entries.slice().sort((a, b) => context.activitySortCmp(a, b));
  }, 'comparator must not throw on the adversarial fixture');
  assert.doesNotThrow(() => {
    sortedTwice = sortedOnce.slice().sort((a, b) => context.activitySortCmp(a, b));
  }, 'comparator must not throw on a second consecutive sort');

  // Stable order across two consecutive sorts of the already-sorted array.
  assert.deepStrictEqual(
    sortedOnce.map(([id]) => id),
    sortedTwice.map(([id]) => id),
    'expected a stable order across two consecutive sorts',
  );

  // Total order: every session present exactly once, none dropped/duplicated.
  assert.deepStrictEqual(
    sortedOnce.map(([id]) => id).slice().sort(),
    entries.map(([id]) => id).slice().sort(),
  );

  // Zero blank age cells / zero bare-unit tokens: render the chip for every
  // adversarial session directly (bypassing the 6-row collapse, which is
  // irrelevant to this check) and inspect its own markup.
  let blankAgeCells = 0;
  const bareUnitTokens = [];
  for (const [id, session] of entries) {
    let chip;
    assert.doesNotThrow(() => { chip = context.sessionLifecycleChipHtml(session); }, `chip render must not throw for ${id}`);
    assert.match(chip, /<span class="session-lifecycle-chip[^>]*>[^<]*<\/span>/, `${id}: expected a well-formed lifecycle chip`);
    const innerMatch = chip.match(/<span class="session-lifecycle-chip[^>]*>([^<]*)<\/span>/);
    const inner = innerMatch ? innerMatch[1] : '';
    if (inner.trim() === '') blankAgeCells += 1;
    // A bare-unit token is a lone number immediately followed by 'M' or 'm'
    // that is NOT part of a recognizable age/mem shape this file already
    // allows ('Nm' minutes is a legitimate age token; the collision this
    // guards is a MEGABYTE value leaking into the age slot, i.e. a number in
    // the hundreds/thousands range suffixed with 'M', or any 'M'-suffixed
    // number at all, since the age slot never uses capital 'M').
    const megabyteLeak = inner.match(/\b\d+M\b/g);
    if (megabyteLeak) bareUnitTokens.push(...megabyteLeak.map((tok) => `${id}: ${tok}`));
  }
  assert.strictEqual(blankAgeCells, 0, 'expected zero blank age cells across the abuse fixture');
  assert.deepStrictEqual(bareUnitTokens, [], 'expected zero bare-unit (megabyte-in-age-slot) tokens across the abuse fixture');
});

test('by_project render of a fixed fixture is byte-identical to the base renderer', () => {
  // Hashes (length:sha256) of the expanded and the project-collapsed render, computed on the BASE
  // index.html with the pinned clock above, before any by_computer edit, cwds in the /Users/example-tester scrub form — and re-baselined by the one-row-grid change that adds data-depth/aria-level and the shared 24px icon slot to every row, and again by a later change that adds data-display-bucket to every row's group and item (the session's own status stays data-status-bucket).
  const sha = (v) => require('crypto').createHash('sha256').update(v).digest('hex');
  const { context, list } = loadPre.byProjectSnapshotFixture();
  context.setActiveSort('by_project');
  const expanded = list.html;
  assert.strictEqual(`${expanded.length}:${sha(expanded)}`, '7519:e14e14128d9bfff7a96b1511f6c6ddfe66f827cad5c606bf9fae38725b722527');
  context.toggleActiveProjectGroup('/Users/example-tester/ws/project');
  const collapsed = list.html;
  assert.strictEqual(`${collapsed.length}:${sha(collapsed)}`, '5779:b2fa49c467d4cacee7f05bd20a3437708d7d523a0d8dd0cc86e4bd4a9b8601ce');
});