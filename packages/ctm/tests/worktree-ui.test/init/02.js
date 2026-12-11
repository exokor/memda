// @test-inputs: ../../../public/js/app/worktrees-panel.js ../../../public/js/core/session-selectors.js ../../../public/js/terminal/runtime-20.js
'use strict';
const S = require('../state');
const loadPhone = require('../parts/01-load-phone');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');
const ATTENTION_BADGE_WITHOUT_LANDING = '<span class="worktree-attn-badge" title="3 commits on feature/b not on main · 2 tracked dirty files" aria-label="3 commits on feature/b not on main · 2 tracked dirty files"><span class="wt-part" aria-hidden="true">&#9998;2</span><span class="wt-part wt-ahead-real" aria-hidden="true">&#8593;3</span></span>';




test('the grid renders This Mac first, then exactly the renderable machines', () => {
  const client = loadPhone.loadMachineClient();
  const rendered = client.context.renderNewSessionMachineCards(
    [S.MACHINE_REACHABLE, S.MACHINE_UNKNOWN, S.MACHINE_UNHEALTHY, S.MACHINE_UNREACHABLE]);
  assert.strictEqual(rendered, true);
  const grid = client.elements.get('ns-machine-grid');
  assert.strictEqual(grid.style.display, '');
  assert.strictEqual(grid.children.map((card) => card.dataset.value).join(','), ',box-1,box-2,box-3');
  const disabled = grid.children.filter((card) => card.classList.contains('disabled'));
  assert.strictEqual(disabled.map((card) => card.dataset.value).join(','), 'box-2,box-3');
  assert.strictEqual(disabled.every((card) => card.onclick === null), true, 'a disabled card is not clickable');
  assert.strictEqual(grid.children[0].classList.contains('selected'), true, 'This Mac starts selected');
  assert.strictEqual(client.elements.get('ns-machine').value, '');
});

// The grid the test above already pins, plus the load line as each card's
// THIRD line — and no third line at all for a box the hub has never sampled.
test('the grid renders the load line as the card third line, and nothing without a sample', () => {
  const client = loadPhone.loadMachineClient();
  const NOW = 1700000000000;
  const sampled = { ...S.MACHINE_REACHABLE, stats: { sample: { cpuPct: 12.4, tasks: { running: 3 } }, checkedAt: NOW - 1000 } };
  const old = { ...S.MACHINE_UNKNOWN, stats: { sample: { cpuPct: 99, tasks: { running: 8 } }, checkedAt: NOW - 10 * 60000 } };
  assert.strictEqual(client.context.renderNewSessionMachineCards([sampled, S.MACHINE_UNHEALTHY, old], NOW), true);
  const grid = client.elements.get('ns-machine-grid');
  assert.strictEqual(grid.children.map((card) => card.dataset.value).join(','), ',box-1,box-3,box-2',
    'registry order is unchanged below the card limit');
  const loads = grid.children.map((card) => loadPhone.machineCardLines(card, 'ns-card-load').map((line) => line.textContent));
  assert.deepStrictEqual(loads, [[], ['CPU 12% · 3 running'], [], ['stats stale']],
    'This Mac and a never-sampled box show nothing, a fresh sample shows its number, a >3x-old sample is labelled');
  // The lines live inside .ns-card-text, so a stats-less card is [icon, .ns-card-text] and
  // its two text lines are name then sub.
  assert.strictEqual(grid.children[2].children.length, 2, 'a stats-less card is still the two-line card of today');
  assert.strictEqual(loadPhone.machineCardLines(grid.children[2]).length, 2, 'name + sub, nothing more');
  assert.strictEqual(loadPhone.machineCardLines(grid.children[2]).pop().className, 'ns-card-sub', 'its last line is still the sub line');
});

test('choosing a machine re-runs the host-path reset and keys path truth by that machine', () => {
  const client = loadPhone.loadMachineClient();
  client.context.renderNewSessionMachineCards([S.MACHINE_REACHABLE]);
  const before = client.resets.count;
  client.context._selectMachineCard('box-1');
  assert.strictEqual(client.elements.get('ns-machine').value, 'box-1');
  assert.strictEqual(client.context.machineSelectionName(), 'Box Alpha');
  assert.strictEqual(client.context.machineQueryParam(), '&machine=box-1');
  assert.strictEqual(client.pickerState.machine, 'box-1', 'the host probe is scoped to the selected box');
  assert.strictEqual(client.pickerState.projectsLoaded, false, "the previous machine's project list is forgotten");
  assert.strictEqual(client.pickerState.projects.length, 0);
  assert.strictEqual(client.resets.count, before + 1, 'the path reset runs on every machine change');
  // A POST that already owns its query string routes by header instead (query/header only).
  const headers = client.context.machineScopedHeaders({ 'Content-Type': 'application/json' });
  assert.strictEqual(headers['X-CTM-Machine'], 'box-1');
  assert.strictEqual(headers['Content-Type'], 'application/json');
  client.context._selectMachineCard('');
  assert.strictEqual(client.context.machineQueryParam(), '');
  assert.strictEqual(client.context.machineScopedHeaders(null)['X-CTM-Machine'], undefined);
});

test('the create frame carries machine for a box and omits it entirely for this Mac', () => {
  const remote = loadPhone.loadMachineClient();
  remote.context.renderNewSessionMachineCards([S.MACHINE_REACHABLE]);
  remote.context._selectMachineCard('box-1');
  remote.elements.get('ns-agent').value = 'claude:';
  remote.elements.get('ns-cwd').value = '/home/example/widgets';
  remote.context.createSession();
  assert.strictEqual(remote.sent.length, 1);
  assert.strictEqual(remote.sent[0].type, 'create');
  assert.strictEqual(remote.sent[0].machine, 'box-1');

  const local = loadPhone.loadMachineClient();
  local.context.renderNewSessionMachineCards([]);
  local.elements.get('ns-agent').value = 'claude:';
  local.elements.get('ns-cwd').value = '/Users/example-someone/widgets';
  local.context.createSession();
  assert.strictEqual(local.sent.length, 1);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(local.sent[0], 'machine'), false,
    'a local create frame is byte-identical to its pre-hub self');
});

test('a worktree create on a box sends box-local paths and no local source field', async () => {
  const client = loadPhone.loadMachineClient();
  client.context.renderNewSessionMachineCards([S.MACHINE_REACHABLE]);
  client.context._selectMachineCard('box-1');
  client.elements.get('ns-agent').value = 'claude:';
  client.elements.get('ns-cwd').value = '/home/example/widgets';
  client.elements.get('ns-worktree').checked = true;
  client.elements.get('ns-worktree-name').value = 'wt-x';
  client.context.createSession();
  await S.flushMicrotasks();

  assert.strictEqual(client.worktreeCalls.length, 1);
  assert.strictEqual(client.worktreeCalls[0].opts.cwd, '/home/example/widgets', 'the source is the box-local path');
  assert.strictEqual(client.worktreeCalls[0].progress.machine, 'box-1', 'POST /api/worktrees/create?machine=<id>');
  assert.strictEqual(client.sent.length, 1);
  assert.strictEqual(client.sent[0].machine, 'box-1');
  assert.strictEqual(client.sent[0].cwd, '/home/example/.worktrees/wt-x');
  for (const forbidden of ['localWorktreePath', 'localPath', 'hubCwd', 'sourceMachine']) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(client.sent[0], forbidden), false,
      `${forbidden} would make the box refuse machine_source_mixed`);
  }
});

test('a local session has no chip; a box session names its machine', () => {
  const client = loadPhone.loadMachineClient();
  assert.strictEqual(client.context.machineChipPresentation({ machine: '' }), null);
  assert.strictEqual(client.context.machineChipHtml({ machine: '' }), '');
  assert.strictEqual(client.context.machineSessionChipNode({ machine: '' }, 's1'), null);

  const row = { _id: 's1', machine: 'box-1', machineName: 'Box Alpha', machineHealth: 'reachable' };
  const view = client.context.machineChipPresentation(row);
  assert.strictEqual(view.name, 'Box Alpha');
  assert.strictEqual(view.label, '◈ Box Alpha');
  assert.strictEqual(view.title, 'Runs on Box Alpha');
  assert.strictEqual(view.unreachable, false);

  const html = client.context.machineChipHtml(row);
  assert.match(html, /class="machine-chip"/);
  assert.match(html, /data-session-id="s1"/);
  assert.match(html, /data-machine-name="Box Alpha"/);
  assert.match(html, /data-machine-health="reachable"/);
  assert.match(html, />◈ Box Alpha</);

  const node = client.context.machineSessionChipNode(row, 's1');
  assert.strictEqual(node.className, 'machine-chip');
  assert.strictEqual(node.textContent, '◈ Box Alpha');
  assert.strictEqual(node.dataset.sessionId, 's1');

  // The presenter tolerates the wire's snake_case twins and a health the client has never seen.
  const snake = client.context.machineChipPresentation({ machine: 'box-1', machine_name: 'Box 2', machine_health: 'unknown' });
  assert.strictEqual(snake.name, 'Box 2');
  assert.strictEqual(snake.unreachable, false);
  // The realm now runs the helper FIRST (public/index.html:40), so a row with no name at
  // all reads the word for a machine this browser holds no row for — never the id. (Before the helper
  // was loaded here the no-helper branch returned '', which no real shell can reach.)
  assert.strictEqual(client.context.machineChipPresentation({ machine: 'box-1' }).name, 'another machine');
});

test('machineHealth unreachable flips the SAME chip into its unreachable state', () => {
  const client = loadPhone.loadMachineClient();
  const row = { _id: 's1', machine: 'box-1', machineName: 'Box Alpha', machineHealth: 'unreachable' };
  const view = client.context.machineChipPresentation(row);
  assert.strictEqual(view.unreachable, true);
  assert.strictEqual(view.label, '⚠ Box Alpha');
  assert.match(view.title, /unreachable \(showing its last known state\)/);
  assert.match(client.context.machineChipHtml(row), /class="machine-chip unreachable"/);
  assert.strictEqual(client.context.machineSessionChipNode(row, 's1').classList.contains('unreachable'), true);
});

test('one presenter reaches every session surface (both row templates, sidebar, tab, standup)', () => {
  const rowTemplates = {
    standupCard: loadPhone.functionRegion(S.INDEX_SOURCE, 'function renderStandupCard('),
    sidebarList: loadPhone.functionRegion(S.INDEX_SOURCE, 'function _activeSessionRowHtml('), // renderSessionList's row template (active-sessions tree)
    sessionItemHtml: loadPhone.functionRegion(S.INDEX_SOURCE, 'function sessionItemHtml('),
    serverSearchResults: loadPhone.functionRegion(S.INDEX_SOURCE, 'function renderServerSearchResults('),
  };
  for (const [name, region] of Object.entries(rowTemplates)) {
    assert.match(region, /machineChipHtml\(/, `${name} renders the machine chip`);
    assert.doesNotMatch(region, /machineHealth ===|machine_health ===/, `${name} never re-derives health — the presenter owns it`);
  }
  assert.match(loadPhone.functionRegion(S.INDEX_SOURCE, 'function _renderTabsLegacy('), /machineSessionChipNode\(/,
    'the legacy tab chrome builds the chip through the same presenter');
  assert.match(loadPhone.functionRegion(S.COMMANDS_SOURCE, 'function _createStreamChromeSessionTab('), /machineSessionChipNode\(unit\.session, id\)/,
    'the stream-chrome tab does too, so both render modes agree');
  // The recent-item row template really is duplicated: both copies call the presenter once (plus the
  // standup card; renderSessionList folds the chip into its branch badge so the frozen function
  // does not grow).
  assert.strictEqual((S.INDEX_SOURCE.match(/machineChip = machineChipHtml\(/g) || []).length, 3);
  assert.match(S.INDEX_SOURCE, /branchBadge = activeSessionBranchBadge\(s\) \+ machineChipHtml\(s\)/);
  assert.match(S.INDEX_SOURCE, /duplicated in renderServerSearchResults\(\) below — both must stay in step/);
  assert.match(S.INDEX_SOURCE, /the SECOND copy of the recent-item row template \(see sessionItemHtml\)/);
  // Fresh facts repaint the already-mounted chip (health can flip without a tab rebuild).
  assert.match(loadPhone.functionRegion(S.COMMANDS_SOURCE, 'function refreshSessionMachineChip('), /classList\.toggle\('unreachable', view\.unreachable\)/);
  assert.match(loadPhone.functionRegion(S.INDEX_SOURCE, 'function onSessionsList('), /refreshSessionMachineChips\(msg\.sessions\)/);
});

test('sessionItemHtml renders the chip for a box row and exactly today\'s markup for a local row', () => {
  const chipStart = S.COMMANDS_SOURCE.indexOf('// ── Machine chip');
  const chipEnd = S.COMMANDS_SOURCE.indexOf('function createSessionsOverviewTab()');
  const ctx = {
    _siShowTitles: false,
    _siThisDevice: true,
    timeAgo: () => '1m',
    SessionActivityUtils: { recentSessionUpdatedValue: () => 0 },
    sessionDisplayText: (s) => s.title || '',
    branchMetaHtml: () => '',
    recentSessionAgentBadgeHtml: () => '',
    recentSessionActiveInfo: () => null,
    recentSessionActiveBadgeHtml: () => '',
    pinnedSessionIds: [],
    state: {},
    escHtml: (value) => String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  };
  vm.createContext(ctx);
  // sessionItemHtml reads its tooltip/aria label from the ONE title module, so the
  // ctx carries the real public/js/core/session-selectors.js (TITLE_SOURCE_LABEL) and the sliced helper.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'js', 'core', 'session-selectors.js'), 'utf8'),
    ctx, { filename: 'session-selectors.js' });
  vm.runInContext(loadPhone.functionRegion(S.INDEX_SOURCE, 'function recentTitleSourceAttr('), ctx, { filename: 'index.html#recentTitleSourceAttr' });
  vm.runInContext(S.COMMANDS_SOURCE.slice(chipStart, chipEnd), ctx, { filename: 'session-commands.js#machine-chip' });
  vm.runInContext(loadPhone.functionRegion(S.INDEX_SOURCE, 'function sessionItemHtml('), ctx, { filename: 'index.html#sessionItemHtml' });

  const base = { sessionId: 's1', project: '/Users/example-someone/project', title: 'Fix the thing' };
  const local = ctx.sessionItemHtml({ ...base, machine: '' });
  assert.doesNotMatch(local, /machine-chip/, 'a local row is rendered exactly as it was before this work');
  const remote = ctx.sessionItemHtml({ ...base, machine: 'box-1', machineName: 'Box Alpha', machineHealth: 'reachable' });
  assert.match(remote, /machine-chip/);
  assert.match(remote, />◈ Box Alpha</);
});

// NOTE: the row-chip-priority guard, its PRE-change meta-test and the
// warm-selection source guard moved OUT of this file — it sits exactly at its 2040-line freeze, and a
// ratchet overage is reported, never compacted away. They now live with the surfaces they guard, both
// unit-runnable and neither frozen:
//   the row-chip-priority guard (+ its two meta-tests) → tests/rendering/scenarios/session-machine-chip.spec.js
//   the warm-selection source guard → tests/rendering/scenarios/session-tab-status.spec.js
// The intended destination was tests/tab-title-tooltips-phases.test.js, but writes to that path are
// denied to this worker (no approval surface); see the implementation report.

test('every picker route is machine-scoped by query or header, never by a body field', () => {
  const projects = loadPhone.functionRegion(S.INDEX_SOURCE, 'function _nsPathLoadProjects(');
  assert.match(projects, /'\/api\/projects\?token=' \+ encodeURIComponent\(state\.token \|\| ''\) \+ machineQueryParam\(\)/);
  assert.match(projects, /nsMachineAfterProjectsLoaded\(_nsPathPickerState\)/);
  const suggest = loadPhone.functionRegion(S.INDEX_SOURCE, 'function _nsFetchFsSuggestions(');
  assert.match(suggest, /'\/api\/path-suggest\?q=' \+ encodeURIComponent\(q\) \+ machineQueryParam\(\)/);
  const probe = loadPhone.functionRegion(S.INDEX_SOURCE, 'function _nsPathRefreshHostStatus(');
  assert.match(probe, /headers: machineScopedHeaders\(\{ 'Content-Type': 'application\/json' \}\)/);
  assert.doesNotMatch(probe, /machine:/, 'a machine field in the probe body would be ignored by the contract');
  assert.match(loadPhone.functionRegion(S.COMMANDS_SOURCE, 'function machineScopedHeaders('), /headers\['X-CTM-Machine'\] = id/);
});

test('the same-repo prefill is plain gitRemoteKey equality — normalization stays server-side', () => {
  const client = loadPhone.loadMachineClient();
  client.context.renderNewSessionMachineCards([S.MACHINE_REACHABLE]);
  // The project the user is in when they pick the box (a subfolder of it counts).
  client.elements.get('ns-cwd').value = '/Users/example-someone/widgets/packages/core';
  client.context._selectMachineCard('box-1');
  // The server normalizes both ends; the client only compares the keys it was handed.
  vm.runInContext("_nsMachineState.localKeysState = 'ok'; _nsMachineState.localRepoKeyPath = { 'github.com/acme/other': '/Users/example-someone/other', 'github.com/acme/widgets': '/Users/example-someone/widgets' };", client.context);

  // The box also has a checkout of a DIFFERENT shared repo, listed first: the prefill follows the
  // selected project's key, never the first repo both machines happen to share.
  const hit = { projects: [{ path: '/home/example/other', gitRemoteKey: 'github.com/acme/other' }, { path: '/home/example/widgets', gitRemoteKey: 'github.com/acme/widgets' }], prefillCwd: '' };
  assert.strictEqual(client.context.nsMachineAfterProjectsLoaded(hit), true);
  assert.strictEqual(client.elements.get('ns-cwd').value, '/home/example/widgets');
  assert.strictEqual(hit.prefillCwd, '/home/example/widgets');
  assert.match(client.elements.get('ns-machine-hint').textContent, /Same repository found on Box Alpha/);

  const miss = { projects: [{ path: '/home/example/other', gitRemoteKey: 'github.com/acme/other' }, { path: '/home/example/norepo', gitRemoteKey: '' }], prefillCwd: '' };
  assert.strictEqual(client.context.nsMachineAfterProjectsLoaded(miss), false);
  assert.match(client.elements.get('ns-machine-hint').textContent, /No checkout on Box Alpha carries this project's git remote/);
  assert.match(client.elements.get('ns-machine-hint').className, /warn/);

  // A local selection never prefills: this machine keeps its own cwd.
  client.context._selectMachineCard('');
  assert.strictEqual(client.context.nsMachineAfterProjectsLoaded(hit), false);
  assert.doesNotMatch(S.COMMANDS_SOURCE, /normalizeGitRemoteKey/, 'the client must not own normalization');
});

test('the Settings → Machines card is gone; the pool is its own page', () => {
  // The card, its loopback-gated form and its server-error helper were deleted with the tab. What is
  // left in session-commands.js is the ONE label pair the picker cards and the machines page
  // both read — a second copy is exactly what this forbids.
  assert.doesNotMatch(S.COMMANDS_SOURCE, /function machinesCardHtml\(/);
  assert.doesNotMatch(S.COMMANDS_SOURCE, /function machinesWritableHere\(/);
  assert.doesNotMatch(S.COMMANDS_SOURCE, /function _machinesServerError\(/);
  assert.doesNotMatch(S.COMMANDS_SOURCE, /function _machinesRegisterError\(/);
  assert.doesNotMatch(S.COMMANDS_SOURCE, /function registerMachine\(/);
  assert.doesNotMatch(S.COMMANDS_SOURCE, /function removeMachine\(/);
  assert.doesNotMatch(S.COMMANDS_SOURCE, /_initMachinesCard/);
  assert.match(S.COMMANDS_SOURCE, /const MACHINE_MANAGE_HREF = '#machines';/);

  const client = loadPhone.loadMachineClient();
  assert.strictEqual(client.context.machineHealthLabel(S.MACHINE_REACHABLE), 'Reachable');
  assert.strictEqual(client.context.machineHealthLabel(null), 'Unknown');
  assert.strictEqual(client.context.machineLastSeenText(S.MACHINE_REACHABLE), 'never seen');
  assert.strictEqual(client.context.machineLastSeenText({ lastSeenAt: 1 }), 'last seen 5m ago');

  // The page — nav item, panel container, one script tag — and NOT the old tab.
  assert.match(S.INDEX_SOURCE, /data-nav="machines"/);
  assert.match(S.INDEX_SOURCE, /<div id="machines-panel" style="display:none/);
  assert.match(S.INDEX_SOURCE, /<script src="js\/app\/machines-page\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/);
  assert.doesNotMatch(S.INDEX_SOURCE, /setup-section-machines/);
  assert.doesNotMatch(S.INDEX_SOURCE, /machines-card-body/);
  assert.doesNotMatch(S.INDEX_SOURCE, /data-tab="machines"/);
  assert.doesNotMatch(S.INDEX_SOURCE, /loadMachinesCard\(/);
});

test('a resume-blocked wire parked on another machine offers "Open on <machine>"', () => {
  const client = loadPhone.loadMachineClient();
  const appended = [];
  const actions = {
    querySelector: (selector) => (selector === '.machine-open-action' ? (appended[0] || null) : null),
    appendChild: (node) => { appended.push(node); return node; },
  };
  const session = { id: 's1' };
  const retried = [];
  client.context._retryBlockedResume = (s) => { retried.push(s); };

  assert.strictEqual(client.context.resumeBlockedOpenOnMachineAction({ id: 's1' }, actions, session), false,
    'a wire with no openOnMachine leaves the card\'s actions untouched');
  assert.strictEqual(client.context.resumeBlockedOpenOnMachineAction({ id: 's1', openOnMachine: { instanceId: 'box-1', displayName: 'Box Alpha' } }, null, session), false,
    'no actions row degrades to nothing');
  assert.strictEqual(client.context.resumeBlockedOpenOnMachineAction({ id: 's1', openOnMachine: { instanceId: 'box-1', displayName: 'Box Alpha' } }, actions, session), true);
  assert.strictEqual(appended.length, 1);
  assert.strictEqual(appended[0].textContent, 'Open on Box Alpha');
  appended[0].onclick();
  assert.deepStrictEqual(retried, [session], "the action sends the session's normal resume, which the hub routes to that box");
  assert.match(appended[0].textContent, /Opening on Box Alpha/);
  // Repaints replace the button instead of stacking a second one.
  const region = loadPhone.functionRegion(S.COMMANDS_SOURCE, 'function resumeBlockedOpenOnMachineAction(');
  assert.match(region, /const previous = actions\.querySelector\('\.machine-open-action'\);\s*if \(previous\) previous\.remove\(\);/);
  // The resume-blocked PAINTER adds it — first paint and remount both rebuild the actions row, so a
  // repaint can never drop the button.
  const runtime = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-20.js'), 'utf8');
  assert.match(runtime, /_appendResumeBlockedActions\(actions, s, msg\);\n\s*if \(typeof resumeBlockedOpenOnMachineAction === 'function'\) resumeBlockedOpenOnMachineAction\(msg, actions, s\);/);
});

test('a machine failure frame is shown verbatim and never retried', () => {
  const errorStart = S.INDEX_SOURCE.indexOf("case 'error': {");
  assert.ok(errorStart > 0, 'expected the error frame handler');
  const errorCase = S.INDEX_SOURCE.slice(errorStart, S.INDEX_SOURCE.indexOf("case 'analysis-progress':", errorStart));
  assert.match(errorCase, /\/\^machine_\/\.test\(String\(msg\.code \|\| ''\)\)/);
  assert.match(errorCase, /toast\(msg\.message \|\| msg\.error \|\| String\(msg\.code \|\| 'Machine error'\),\s*\{ type: 'error', title: 'Machine error', key: 'machine-error:'/);
  assert.doesNotMatch(errorCase, /send\(|retry/i, 'a machine_unreachable create is reported, never retried');
});

test('live check: a parked box session the hub cannot reach says so, never "memory pressure"', () => {
  const source = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', 'session-selectors.js'), 'utf8');
  const projected = [];
  const context = { _projectSessionLifecycle: (s, lifecycle, detail) => projected.push(detail) };
  vm.createContext(context);
  // `_projectSessionParked` now names the box through `_parkedMachineLabel`, so the vm
  // realm needs BOTH regions — the extractor takes one function at a time.
  vm.runInContext(loadPhone.functionRegion(source, 'function _parkedMachineLabel(')
    + '\n' + loadPhone.functionRegion(source, 'function _projectSessionParked('), context);

  context._projectSessionParked({ meta: { parkReason: 'remote-mirror', machineName: 'Lab Box', machineHealth: 'unreachable' } });
  assert.match(projected[0].detail, /^Runs on Lab Box, which is not reachable right now\. This is its last known state/);
  assert.doesNotMatch(projected[0].detail, /memory pressure/);
  context._projectSessionParked({ meta: { park_reason: 'remote-mirror' } });
  assert.match(projected[1].detail, /^Runs on another machine\./, 'no name on the wire: a neutral label, never a hostname');
  context._projectSessionParked({ meta: { parkReason: 'memory' } });
  assert.match(projected[2].detail, /memory pressure/, 'local parks keep their copy');
});

// ── The landing-queue surfaces ─────────────────────────────────────────────────────────────
// (local landing queue, multi-session integration), re-cut by
// (landing chip split and train ETA). The desktop formatters live in
// index.html; the phone's are public/m/app.js's own. They must agree byte-for-byte for the same input
// — that is the phone parity rule — so both are extracted from their real sources and compared here.
S.LANDING_DESKTOP_FUNCTIONS = [
  'landingDurationText', 'landingQueueText', 'landingTitleText',
  'landingChipText', 'landingChipHtml', 'workspaceTrackingAttentionStatus',
  'worktreeAttentionBadge',
];

// The badge output for the fresh 2-dirty/3-patch row, spelled out so "did not change" is checked
// against a literal rather than against itself. The count line moved to the shared
// `CTMGitCountText.title` form ("<n> commits on <head> not on <base>"), with the tracked-dirty
// clause riding after it — see the observed string in the (a) test below.


test('the row shows the place in line, in its OWN chip beside the git badge', () => {
  const client = loadPhone.loadLandingBadge();
  const landing = { jobId: 'job-1', state: 'queued', position: 2, total: 3, eta_s: 1380, radar: { max: null, with: [] } };
  assert.strictEqual(client.landingChipText(landing), '⇡#2/3', 'the row text carries no time');
  const badge = client.worktreeAttentionBadge(loadPhone.landingSession(loadPhone.landingTrackingRow(landing)));
  // The amber git badge keeps its own subjects and its own title; the queue is a SIBLING, not a part.
  const gitBadge = badge.slice(0, badge.indexOf('<span class="landing-queue-chip"'));
  assert.match(gitBadge, /^<span class="worktree-attn-badge" /);
  assert.match(gitBadge, /&#9998;2/);
  assert.match(gitBadge, /&#8593;3/);
  assert.match(gitBadge, /title="3 commits on feature\/b not on main · 2 tracked dirty files"/);
  assert.doesNotMatch(gitBadge, /⇡|landing queue/, 'the git badge never carries the queue text or title');
  assert.match(badge, /<span class="landing-queue-chip" title="landing queue: job 2 of 3 · about 23m" aria-label="landing queue: job 2 of 3 · about 23m">⇡#2\/3<\/span>$/);

  // `↑1` (this branch) and `⇡#6/8` (the box's queue) as two chips.
  const ahead = loadPhone.landingTrackingRow(
    { jobId: 'job-6', state: 'queued', position: 6, total: 8 },
    { tracked: { state: 'known', dirtyPaths: 0 }, integration: { state: 'known', patchUniqueCommits: 1, baseRef: 'main', mergeEffect: 'changes' } },
  );
  const html = client.worktreeAttentionBadge(loadPhone.landingSession(ahead));
  const aheadGit = html.slice(0, html.indexOf('<span class="landing-queue-chip"'));
  assert.match(aheadGit, /&#8593;1/);
  assert.doesNotMatch(aheadGit, /⇡/);
  // No eta_s and no trainsAhead on the wire (an older server): the title keeps its short form.
  assert.match(html, />⇡#6\/8<\/span>$/);
  assert.match(html, /aria-label="landing queue: job 6 of 8">/);
});

test('no position renders the state word; a running train renders ⇡gating', () => {
  const client = loadPhone.loadLandingBadge();
  assert.strictEqual(client.landingChipText({ position: 2, total: 3, eta_s: null }), '⇡#2/3');
  assert.strictEqual(client.landingChipText({ position: 1, total: 1 }), '⇡#1/1');
  // A null position with a state shows the state word instead (⇡landed / ⇡blocked).
  assert.strictEqual(client.landingChipText({ position: null, total: 2, state: 'landed' }), '⇡landed');
  assert.strictEqual(client.landingChipText({ position: null, total: 2, state: 'blocked', eta_s: 60 }), '⇡blocked');
  // A job inside the RUNNING train is gating, whatever position the server sent, and the
  // legacy `gating` state word (older servers) reads the same.
  assert.strictEqual(client.landingChipText({ state: 'in_progress', position: 2, total: 8, eta_s: 300 }), '⇡gating');
  assert.strictEqual(client.landingChipText({ state: 'gating', position: 2, total: 8 }), '⇡gating');
  assert.strictEqual(client.landingQueueText({ state: 'in_progress' }), '⇡gating');
  // Nothing to say → '' (so the caller renders no chip at all).
  assert.strictEqual(client.landingQueueText(null), '');
  assert.strictEqual(client.landingQueueText({}), '');
});

test('the conflict radar never rides the session row — only the queue part does', () => {
  // The row once showed "⚠L3 ×14": a pairwise conflict count that was mostly ledger-file noise on idle
  // sessions. The radar now lives only in the details panel's Radar row and memda_landing_conflicts.
  const client = loadPhone.loadLandingBadge();
  const onePeer = { max: 'L3', with: [{ session: 's2', branch: 'feat/x', level: 'L3' }] };
  assert.strictEqual(client.landingChipText({ position: 1, total: 1, radar: onePeer }), '⇡#1/1');
  const badge = client.worktreeAttentionBadge(loadPhone.landingSession(loadPhone.landingTrackingRow({
    position: 1, total: 1, state: 'queued', radar: onePeer,
  })));
  assert.match(badge, /<span class="landing-queue-chip" title="landing queue: job 1 of 1" aria-label="landing queue: job 1 of 1">⇡#1\/1<\/span>/);
  assert.doesNotMatch(badge, /wt-radar|⚠|radar L3/);

  // A clean session whose only news is an L3 radar renders no badge at all.
  assert.strictEqual(
    client.worktreeAttentionBadge(loadPhone.landingSession(loadPhone.landingTrackingRow(
      { position: null, total: 1, state: null, radar: onePeer },
      { tracked: { state: 'known', dirtyPaths: 0 }, integration: { state: 'known', patchUniqueCommits: 0, baseRef: 'main', mergeEffect: 'unchanged' } },
    ))),
    '',
    'radar-only news on a clean branch is no badge',
  );
});

test('a clean branch shows the landing chip ALONE — no amber badge', () => {
  const client = loadPhone.loadLandingBadge();
  const tracking = loadPhone.landingTrackingRow(
    { jobId: 'job-1', state: 'queued', position: 1, total: 1, eta_s: 1380, radar: { max: null, with: [] } },
    {
      checkout: { kind: 'branch', branch: 'main', ref: 'refs/heads/main', oid: 'a'.repeat(40) },
      tracked: { state: 'known', dirtyPaths: 0 },
      integration: { state: 'known', patchUniqueCommits: 0, baseRef: 'main', mergeEffect: 'unchanged' },
    },
    { lastActivityCheckout: { kind: 'branch', ref: 'refs/heads/main', branch: 'main', oid: 'a'.repeat(40) } },
  );
  const badge = client.worktreeAttentionBadge(loadPhone.landingSession(tracking, 'main'));
  assert.strictEqual(
    badge,
    '<span class="landing-queue-chip" title="landing queue: job 1 of 1 · about 23m" aria-label="landing queue: job 1 of 1 · about 23m">⇡#1/1</span>',
    'no git news → no amber badge; the queue chip alone — the guard must not swallow it',
  );
  assert.doesNotMatch(badge, /worktree-attn-badge/);
});

test('landing null/absent leaves the existing badge output byte-identical', () => {
  const client = loadPhone.loadLandingBadge();
  const absent = client.worktreeAttentionBadge(loadPhone.landingSession(loadPhone.landingTrackingRow(undefined)));
  const explicitNull = client.worktreeAttentionBadge(loadPhone.landingSession(loadPhone.landingTrackingRow(null)));
  assert.strictEqual(absent, ATTENTION_BADGE_WITHOUT_LANDING);
  assert.strictEqual(explicitNull, ATTENTION_BADGE_WITHOUT_LANDING);
  // A session with neither attention nor landing still renders nothing at all.
  assert.strictEqual(client.worktreeAttentionBadge({ id: 'plain', meta: {} }), '');
});

test('a radar peer branch name never reaches the row badge, as markup or as text', () => {
  const client = loadPhone.loadLandingBadge();
  const landing = {
    position: 1, total: 1, state: 'queued',
    radar: { max: 'L3', with: [{ session: 's2', branch: '<img src=x onerror=alert(1)>', level: 'L3' }] },
  };
  const badge = client.worktreeAttentionBadge(loadPhone.landingSession(loadPhone.landingTrackingRow(landing)));
  assert.doesNotMatch(badge, /<img/);
  assert.doesNotMatch(badge, /onerror|radar/);
});

test('ONE source — both surfaces render the module, and the module is right', () => {
  const desktop = loadPhone.loadLandingBadge();
  const phone = loadPhone.loadPhoneLandingFormatters();
  // The shared module (public/js/landing-chip-text.js), loaded exactly as both <script> tags load it.
  const mod = loadPhone.loadLandingChipTextModule();
  const cases = [
    { position: 2, total: 3, eta_s: 1380, state: 'queued' },
    { position: 2, total: 3, eta_s: null, state: 'queued' },
    { position: 1, total: 1, eta_s: 0, state: 'queued' },
    { position: null, total: 4, eta_s: null, state: 'blocked' },
    { position: 1, total: 1, eta_s: 59, state: 'gating', radar: { max: 'L3', with: [{ session: 's2', branch: 'feat/x', level: 'L3' }] } },
    { position: null, total: 2, state: 'landed', radar: { max: 'L2', with: [{ branch: 'feat/a' }, { branch: 'feat/b' }] } },
    { position: 3, total: 3, eta_s: 3600, radar: { max: 'L1', with: [{ branch: 'feat/c' }] } },
    { position: 6, total: 8, state: 'queued', eta_s: 1400, eta_p90_s: 2820, trainsAhead: 1 },
    { position: 6, total: 8, state: 'queued', eta_s: null, eta_p90_s: null, trainsAhead: 1 },
    { state: 'in_progress', position: 2, total: 8, eta_s: 1400, eta_p90_s: 2820, trainsAhead: 0 },
    { state: 'gating', eta_s: 90, eta_p90_s: 2820 },
    { position: 4, total: 8, eta_s: 2820, eta_p90_s: 2820, trainsAhead: 2 },
    { position: 7, total: 8, eta_s: 100000, eta_p90_s: null, trainsAhead: 12 },
    { position: 0, total: 0, state: 'queued', eta_s: -30, trainsAhead: null },
    { radar: { max: 'L3', with: [] } },
    {},
    null,
  ];
  for (const landing of cases) {
    const label = JSON.stringify(landing);
    // Each surface is checked against the MODULE, not against the other surface. Two copies agreeing
    // was the old test, and it could not see both of them drifting the same way.
    assert.strictEqual(desktop.landingQueueText(landing), mod.queueText(landing), `desktop row text !== module for ${label}`);
    assert.strictEqual(desktop.landingTitleText(landing), mod.titleText(landing), `desktop title !== module for ${label}`);
    assert.strictEqual(desktop.landingChipText(landing), mod.queueText(landing), `desktop chip alias !== module for ${label}`);
    assert.strictEqual(phone.landingQueueText(landing), mod.queueText(landing), `phone row text !== module for ${label}`);
    assert.strictEqual(phone.landingTitleText(landing), mod.titleText(landing), `phone title !== module for ${label}`);
    assert.strictEqual(
      phone.landingChipText({ workspaceTracking: { landing } }),
      mod.queueText(landing),
      `phone card text !== module for ${label}`,
    );
  }
  // The module is the frozen, closed object both pages publish: the three formatters, and nothing a
  // caller could patch at runtime.
  assert.deepStrictEqual(Object.keys(mod).sort(), ['durationText', 'queueText', 'titleText']);
  assert.ok(Object.isFrozen(mod), 'the shared module is frozen');
  // The wiring itself, read out of the two real sources: each surface's formatter is a ONE-LINE
  // delegation to the module. The value checks above cannot see a body pasted back into a surface —
  // a copy that agrees still agrees — so the delegation is asserted as source, not as behaviour.
  const delegate = (name, method) => new RegExp(`function ${name}\\(\\w+\\) \\{ return window\\.CTMLandingChipText\\.${method}\\(\\w+\\); \\}`);
  assert.match(S.readDashboardClientSource(path.join(S.__dirname, '..')), delegate('landingQueueText', 'queueText'), 'the desktop row text delegates to the module');
  assert.match(S.readDashboardClientSource(path.join(S.__dirname, '..')), delegate('landingTitleText', 'titleText'), 'the desktop title delegates to the module');
  assert.match(S.MOBILE_APP_SOURCE, delegate('landingQueueText', 'queueText'), 'the phone row text delegates to the module');
  assert.match(S.MOBILE_APP_SOURCE, delegate('landingTitleText', 'titleText'), 'the phone title delegates to the module');
  // …and neither frozen client still carries the module's body (the old private copies are gone).
  for (const [label, source] of [['desktop', S.readDashboardClientSource(path.join(S.__dirname, '..'))], ['phone', S.MOBILE_APP_SOURCE]]) {
    assert.doesNotMatch(source, /Math\.round\(seconds \/ 60\)/, `the ${label} client no longer formats a duration itself`);
    assert.doesNotMatch(source, /train\$\{landing\.trainsAhead === 1/, `the ${label} client no longer builds the title itself`);
  }
  // The duration anchors …
  assert.strictEqual(mod.durationText(0), '0m');
  assert.strictEqual(mod.durationText(1400), '23m');
  assert.strictEqual(mod.durationText(31413), '8h44m');
  // … and every boundary/non-number through the desktop alias, which must be the module's own answer.
  for (const seconds of [1, 29, 30, 59, 60, 90, 1380, 2820, 3600, 7200, 90061, -30, null, undefined, NaN, Infinity, '23']) {
    assert.strictEqual(
      mod.durationText(seconds),
      desktop.landingDurationText(seconds),
      `duration text disagrees for ${String(seconds)}`,
    );
  }
  // A job inside the RUNNING train, and the legacy `gating` state word (older servers), both
  // read ⇡gating — whatever position the server sent.
  assert.strictEqual(mod.queueText({ state: 'in_progress', position: 2, total: 8 }), '⇡gating');
  assert.strictEqual(mod.queueText({ state: 'gating' }), '⇡gating');
  assert.strictEqual(phone.landingQueueText({ state: 'gating', position: 2, total: 8 }), '⇡gating');
  // The title, spelled out for the socket-screenshot input (en dash, "1 train" singular) …
  assert.strictEqual(
    mod.titleText({ position: 6, total: 8, state: 'queued', eta_s: 1400, eta_p90_s: 2820, trainsAhead: 1 }),
    'landing queue: job 6 of 8 · 1 train ahead · about 23m–47m',
  );
  // … and its no-eta short form.
  assert.strictEqual(
    mod.titleText({ position: 6, total: 8, state: 'queued', eta_s: null, eta_p90_s: null, trainsAhead: 1 }),
    'landing queue: job 6 of 8 · 1 train ahead',
  );
  assert.strictEqual(mod.queueText({ position: 6, total: 8, state: 'queued', eta_s: 1400 }), '⇡#6/8');
  // The rendered row text of the first fixture, spelled out (⇡#2/3), so the checks above are anchored
  // to the fixture's own string and not merely to the module agreeing with itself.
  assert.strictEqual(phone.landingChipText({ workspaceTracking: { landing: cases[0] } }), '⇡#2/3');
  // The title is '' exactly when the row text is, so "is there a chip?" has ONE answer.
  for (const empty of [null, undefined, {}, { state: '' }, { position: null, total: 3, state: null }]) {
    assert.strictEqual(mod.queueText(empty), '');
    assert.strictEqual(mod.titleText(empty), '');
    assert.strictEqual(desktop.landingQueueText(empty), '');
  }
});

test('the details panel adds the Landing job and Radar rows, and omits them when empty', () => {
  const view = S.WorkspaceTracking.present(loadPhone.landingTrackingRow({
    jobId: 'job-2', state: 'queued', position: 2, total: 3, eta_s: 1380,
    radar: { max: 'L3', with: [
      { session: 's2', branch: 'feat/x', level: 'L3' },
      { session: 's3', branch: 'feat/y', level: 'L2' },
    ] },
  }));
  assert.deepStrictEqual(view.landing, {
    jobId: 'job-2', state: 'queued', position: 2, total: 3, eta_s: 1380,
    radar: { max: 'L3', with: [
      { session: 's2', branch: 'feat/x', level: 'L3' },
      { session: 's3', branch: 'feat/y', level: 'L2' },
    ] },
  });
  const rows = S.WorkspaceTracking.detailRows(view);
  assert.deepStrictEqual(rows.find((row) => row[0] === 'Landing job'), ['Landing job', '#2 of 3 · queued · ETA 23m']);
  assert.deepStrictEqual(rows.find((row) => row[0] === 'Radar'), ['Radar', 'L3 with feat/x, L2 with feat/y']);

  // Nothing to say: the rows are absent, and the rest of the panel is exactly the rows it always had.
  const quiet = S.WorkspaceTracking.present(loadPhone.landingTrackingRow(null));
  assert.strictEqual(quiet.landing, null);
  assert.deepStrictEqual(S.WorkspaceTracking.detailRows(quiet), S.WorkspaceTracking.detailRows(S.WorkspaceTracking.present(loadPhone.landingTrackingRow(undefined))));
  assert.strictEqual(S.WorkspaceTracking.detailRows(quiet).some((row) => row[0] === 'Landing job' || row[0] === 'Radar'), false);

  // A hand-built payload cannot invent a position or a level: both normalise away.
  const garbage = S.WorkspaceTracking.present(loadPhone.landingTrackingRow({
    position: '2', total: '3', state: 7, eta_s: 'soon', radar: { max: 'L9', with: [{ branch: 'feat/z', level: 'L9' }, 'nope'] },
  }));
  assert.deepStrictEqual(garbage.landing, { jobId: null, state: null, position: null, total: 0, eta_s: null, radar: { max: null, with: [] } });
  assert.strictEqual(S.WorkspaceTracking.detailRows(garbage).some((row) => row[0] === 'Landing job' || row[0] === 'Radar'), false);
});

test('the worktrees panel probes one distinct repo and spells the runner-live button state', async () => {
  const frontend = require('../../../bin/frontend-source');
  const capture = await frontend.captureFrontendProgram(path.join(S.__dirname, '..', 'public', 'js', 'app', 'worktrees-panel.js'));
  const context = { _wtCache: { repoRoot: '/repo' }, document: { createElement: () => ({}) } };
  vm.createContext(context);
  frontend.runFrontendProgram(capture, context);
  context._wtCache.repoRoot = '/repo';

  // The panel lists ONE repo's worktrees, so the probes collapse to the main worktree's path; a
  // per-item `repo` (if the server ever adds one) wins over the derived path.
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(context._wtLandingRepos([
      { path: '/repo/.claude/worktrees/a', isMain: false },
      { path: '/repo', isMain: true },
      { path: '/repo/.claude/worktrees/b', isMain: false, repo: '/other' },
    ]))),
    ['/repo', '/other'],
  );
  assert.deepStrictEqual(JSON.parse(JSON.stringify(context._wtLandingRepos([]))), ['/repo'], 'no items: the cached repo root');

  const button = { disabled: false, textContent: '', title: '' };
  context._wtLandingSetRunnerState(button, { jobId: 'job-9', alive: true, host: 'box' });
  assert.strictEqual(button.disabled, true);
  assert.strictEqual(button.textContent, 'Runner live (job job-9)');
  assert.match(button.title, /job job-9/);
  context._wtLandingSetRunnerState(button, null);
  assert.strictEqual(button.disabled, false);
  assert.strictEqual(button.textContent, 'Run queue');
});

test('a phone card with a landing view but no worktree diff renders one landing chip and does not throw', () => {
  const phone = loadPhone.loadPhoneSessionSurfaces();
  const card = { id: 'phone-1', workspaceTracking: { landing: { position: 1, total: 1, eta_s: null, radar: { max: null, with: [] } } } };
  assert.strictEqual(phone.sessionWorktreeDiff(card), null, 'no worktree status: the diff is absent');

  for (const interactive of [false, true]) {
    const html = phone.sessionDiffTags(card, { interactive });
    assert.strictEqual(
      (html.match(/class="session-diff-chip landing[^"]*"/g) || []).length,
      1,
      `exactly one landing chip (interactive=${interactive})`,
    );
    assert.match(html, />⇡#1\/1<\/span>/);
    // The time is on the tooltip, not the row; the wrapper label uses the same title text.
    assert.match(html, /class="session-diff-chip landing" title="landing queue: job 1 of 1" aria-label="landing queue: job 1 of 1"/);
    assert.match(html, /class="session-diff-tags" aria-label="landing queue: job 1 of 1"/);
    assert.doesNotMatch(html, /session-diff-chip-action/);
  }

  // A card that also has real unmerged work keeps both chips (the guards must not swallow them).
  const dirtyCard = { id: 'phone-2', worktreeStatus: { branch: 'feat/a', dirtyFiles: 2, unmergedCommits: 3 }, workspaceTracking: { landing: { position: 1, total: 1, eta_s: null, radar: { max: null, with: [] } } } };
  const html = phone.sessionDiffTags(dirtyCard, { interactive: false });
  assert.match(html, />2 files<\/span>/);
  assert.match(html, />3 commits<\/span>/);
  assert.match(html, />⇡#1\/1<\/span>/);
  assert.doesNotThrow(() => phone.sessionDiffTags({ id: 'phone-3' }, { interactive: true }), 'no diff and no landing: empty string');
  assert.strictEqual(phone.sessionDiffTags({ id: 'phone-3' }, { interactive: true }), '');
});

test('the phone row mark carries the same text as the desktop landing chip, and nothing when there is no landing', () => {
  const desktop = loadPhone.loadLandingBadge();
  const phone = loadPhone.loadPhoneSessionSurfaces();
  const landing = { position: 1, total: 1, eta_s: null, radar: { max: 'L3', with: [{ session: 's2', branch: 'feat/x', level: 'L3' }] } };
  const card = { id: 'phone-4', workspaceTracking: { landing } };
  assert.strictEqual(
    phone.sessionLandingMark(card),
    '<span class="row-diff-mark landing" title="landing queue: job 1 of 1">⇡#1/1</span>',
  );
  assert.strictEqual(phone.landingChipText(card), desktop.landingChipText(landing), 'phone row mark text === desktop chip text');
  assert.strictEqual(phone.sessionLandingMark({ id: 'phone-5', workspaceTracking: { landing: null } }), '');
  assert.strictEqual(phone.sessionLandingMark({ id: 'phone-6' }), '');
  // No radar at all → the same mark: the radar never changes the row.
  assert.strictEqual(
    phone.sessionLandingMark({ id: 'phone-7', workspaceTracking: { landing: { position: 1, total: 1, eta_s: null, radar: { max: null, with: [] } } } }),
    '<span class="row-diff-mark landing" title="landing queue: job 1 of 1">⇡#1/1</span>',
  );
  // A gating job on the row mark: the legacy state word and the new one read the same, and the title
  // carries the remaining range (p50–p90) the row does not.
  assert.strictEqual(
    phone.sessionLandingMark({ id: 'phone-8', workspaceTracking: { landing: { state: 'in_progress', position: 2, total: 8, eta_s: 1400, eta_p90_s: 2820, trainsAhead: 0 } } }),
    '<span class="row-diff-mark landing" title="landing queue: gating now · about 23m–47m left">⇡gating</span>',
  );
});

// ---- Followup (physical source input ownership) ----------------------------------------------
// Derive the original direct source readers from their actual const bindings and CJS entry anchors.
// Helper corpus ownership is qualified independently against the actual helper capture.
require('node:test').test('input ownership: the entry declares exactly the product files its emitted readers read', () => {
  const assert = require('node:assert/strict');
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const { frontendReadSites } = require('../../helpers/frontend-read-sites');
  const FRAGMENT = 'worktree-ui.test';
  const READER_RELS = ["worktree-ui.test.js", "worktree-ui.test/init/01.js", "worktree-ui.test/init/02.js", "worktree-ui.test/parts/01-load-phone.js", "worktree-ui.test/state.js"];
  const BINDING_OWNERS = {};
  // Before complete-program caching: 18 physical sites (init/01: 4, init/02: 3, parts: 11).
  // Now: 11 physical + 4 frontend sites (init/01: 4, init/02: 2 + 1, parts: 5 + 3).
  // Parts lost four panel reads, one delete read and one index read; added two captures and one inspection.
  // +1 (init/01): the new-session machine section moved into its own classic script
  // (public/js/new-session-machine-section.js), so the harness reads that file too.
  // +1 (init/01): the New Session "Use Worktree" gate moved into its own classic script
  // (public/js/new-session-worktree-gate.js) — index.html is at its file-size freeze ceiling — so the
  // harness reads that file too.
  // +1 (init/01): the phone realm now reads the ONE owner-label helper classic script
  // (public/js/core/machine-owner-label.js), the file BOTH shells load before anything that names a
  // machine (public/index.html:40, public/m/index.html:554); `phoneMachineDisplayName` and the chip
  // read `globalThis.CTMMachineLabel`, so a realm without it never proves the label ladder.
  const EXPECTED_READ_SITES = 19;
  // The LOGICAL entry directory: what `S.__dirname` stands for at runtime.
  const testsDir = S.__dirname;
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  const entryAbs = path.join(testsDir, `${FRAGMENT}.js`);
  const readSource = (relPath) => fs.readFileSync(path.join(testsDir, relPath), 'utf8');

  const walk = (node, visit, parent = null) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node, parent);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, visit, node);
    }
  };
  // `const fs = require('node:fs')` / `const fs = require('fs')`: the whole builtin object, never a
  // destructured lookalike. `path` is matched the same way.
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments.length === 1
    && node.init.arguments[0].type === 'Literal' && node.init.arguments[0].value === spec
    ? node.id.name : null);

  const asts = new Map();
  const parents = new WeakMap();
  const nodeOwners = new WeakMap();
  for (const relPath of READER_RELS) {
    const ast = acorn.parse(readSource(relPath).split('// ---- Followup')[0],
      { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
    walk(ast, (node, parent) => { parents.set(node, parent); nodeOwners.set(node, ast); });
    asts.set(relPath, ast);
  }

  // The bounded execution corpus is the actual loader's resolved dependency set.
  const entryRelPath = `packages/ctm/tests/${FRAGMENT}.js`;
  const loader = graphLib.parseFile(entryRelPath, readSource(`${FRAGMENT}.js`));
  assert.equal(loader.scanError, null);
  const resolvedMembers = [...new Set(loader.edges.map((specifier) => graphLib.resolveSpecifier(
    entryAbs, specifier, repoRoot, graphLib.DEFAULT_ROOTS)).filter(Boolean)
    .map((absolute) => path.relative(repoRoot, absolute).split(path.sep).join('/')))].sort();
  assert.deepEqual(resolvedMembers, READER_RELS.filter((rel) => rel !== `${FRAGMENT}.js`)
    .map((rel) => `packages/ctm/tests/${rel}`).sort(), 'the corpus matches the actual entry imports');
  assert.equal(path.resolve(__dirname, '..', '..'), testsDir, 'the forwarded base is the logical tests directory');
  const expectedState = path.join(testsDir, FRAGMENT, 'state.js');
  const dirnameWrites = [];
  const forwardedRequireWrites = [];
  for (const [relPath, ast] of asts) {
    if (relPath !== `${FRAGMENT}/state.js`) {
      const states = ast.body.flatMap((stmt) => stmt.type === 'VariableDeclaration' ? stmt.declarations : [])
        .filter((decl) => decl.id.type === 'Identifier' && decl.id.name === 'S');
      assert.equal(states.length, 1, `${relPath} has one Program state import`);
      const state = states[0].init;
      assert.ok(state && state.type === 'CallExpression' && state.callee.name === 'require'
        && state.arguments.length === 1 && typeof state.arguments[0].value === 'string');
      assert.equal(graphLib.resolveSpecifier(path.join(testsDir, relPath), state.arguments[0].value,
        repoRoot, graphLib.DEFAULT_ROOTS), expectedState, `${relPath} loads the same physical state`);
    }
    walk(ast, (node) => {
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument : null;
      const chain = [];
      let base = target;
      while (base && base.type === 'MemberExpression') {
        chain.unshift(base.computed ? base.property.value : base.property.name);
        base = base.object;
      }
      if (base && base.type === 'Identifier' && base.name === 'S' && chain[0] === '__require') {
        assert.ok(chain.length === 1 && node.type === 'AssignmentExpression' && node.operator === '='
          && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
        'the forwarded require and its resolve method cannot be overwritten');
        forwardedRequireWrites.push({ relPath, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
      if (node.type === 'CallExpression') assert.ok(!node.arguments.some((argument) => argument.type === 'Identifier' && argument.name === 'S'),
        'the state object does not escape to an opaque mutator');
      if (node.type !== 'AssignmentExpression' || node.left.type !== 'MemberExpression'
        || node.left.object.type !== 'Identifier' || node.left.object.name !== 'S') return;
      if ((node.left.computed ? node.left.property.value : node.left.property.name) === '__dirname') {
        dirnameWrites.push({ relPath, operator: node.operator, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
    });
  }
  assert.deepEqual(forwardedRequireWrites, [{ relPath: `${FRAGMENT}.js`, rhs: 'require' }],
    'only the entry captures its own lexical require');
  assert.deepEqual(dirnameWrites, [{ relPath: `${FRAGMENT}.js`, operator: '=', rhs: '__dirname' }],
    'only the loader assigns its lexical dirname; no nested writer changes the base');

  // --- Program-level `S.<name>` writes: exactly one `S.__dirname` capture, and in the logical entry ---
  const dirnameCaptures = [];
  const programBindings = new Map();
  const duplicateBindings = [];
  let fsAliasCount = 0;
  let pathAliasCount = 0;
  for (const [relPath, ast] of asts) {
    for (const statement of ast.body) {
      if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression') continue;
      const { left, right } = statement.expression;
      if (left.type !== 'MemberExpression' || left.computed) continue;
      if (left.object.type !== 'Identifier' || left.object.name !== 'S' || left.property.type !== 'Identifier') continue;
      if (left.property.name === '__dirname') {
        dirnameCaptures.push({ relPath, value: right.type === 'Identifier' ? right.name : '<non-identifier>' });
        continue;
      }
      if (right.type !== 'CallExpression' || right.callee.type !== 'MemberExpression' || right.callee.computed) continue;
      if (right.callee.property.name !== 'join' || right.callee.object.type !== 'Identifier') continue;
      if (programBindings.has(left.property.name)) { duplicateBindings.push(left.property.name); continue; }
      programBindings.set(left.property.name, { relPath, expr: right, operator: statement.expression.operator });
    }
    const fsAliases = new Set();
    const pathAliases = new Set();
    walk(ast, (node) => {
      const fsAlias = moduleAlias(node, 'node:fs') || moduleAlias(node, 'fs');
      if (fsAlias) fsAliases.add(fsAlias);
      const pathAlias = moduleAlias(node, 'node:path') || moduleAlias(node, 'path');
      if (pathAlias) pathAliases.add(pathAlias);
    });
    // This extractor supports only this family's unique immutable Program/suite aliases. Reject a
    // nested/hoisted shadow instead of treating an identically spelled name as a binding.
    const bindingNames = (pattern) => {
      if (!pattern) return [];
      if (pattern.type === 'Identifier') return [pattern.name];
      if (pattern.type === 'RestElement') return bindingNames(pattern.argument);
      if (pattern.type === 'AssignmentPattern') return bindingNames(pattern.left);
      if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(bindingNames);
      if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap((property) =>
        bindingNames(property.type === 'RestElement' ? property.argument : property.value));
      return [];
    };
    const aliases = new Set(['S', ...fsAliases, ...pathAliases]);
    const definitions = new Map([...aliases].map((name) => [name, []]));
    walk(ast, (node) => {
      const names = node.type === 'VariableDeclarator' ? bindingNames(node.id)
        : /Function/.test(node.type) || node.type === 'ArrowFunctionExpression'
          ? [...bindingNames(node.id), ...node.params.flatMap(bindingNames)]
          : node.type === 'CatchClause' ? bindingNames(node.param)
            : /Class/.test(node.type) ? bindingNames(node.id) : [];
      for (const name of names) {
        assert.ok(name !== 'require' && name !== '__dirname', `${relPath} cannot shadow a lexical CJS anchor`);
        if (definitions.has(name)) definitions.get(name).push(node);
      }
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete'
          ? node.argument : null;
      if (target && target.type === 'Identifier') {
        assert.ok(!aliases.has(target.name) && target.name !== 'require' && target.name !== '__dirname', `${relPath} cannot rebind a reader alias`);
      }
      if (target && target.type === 'MemberExpression' && target.object.type === 'Identifier') {
        const property = target.computed ? target.property.value : target.property.name;
        if (fsAliases.has(target.object.name) || pathAliases.has(target.object.name)) {
          assert.ok(!target.computed || typeof property === 'string', `${relPath} cannot write an unknown builtin property`);
          assert.ok(!(fsAliases.has(target.object.name) && property === 'readFileSync')
            && !(pathAliases.has(target.object.name) && property === 'join'),
          `${relPath} cannot overwrite a builtin reader method`);
        }
        if (target.object.name === 'S' && (property === '__dirname' || Object.hasOwn(BINDING_OWNERS, property))) {
          assert.ok(node.type === 'AssignmentExpression' && node.operator === '='
            && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
          `${relPath} changes a path anchor outside its Program assignment`);
        }
        if (target.object.name === 'S' && target.computed) {
          assert.ok(target.property.type === 'Literal' && typeof target.property.value === 'string',
            `${relPath} cannot write an unknown state property`);
        }
      }
    });
    const aliasScopes = new Map();
    for (const name of aliases) {
      if (relPath === `${FRAGMENT}/state.js` && name === 'S') continue;
      const declarations = definitions.get(name);
      assert.ok(declarations.length > 0, `${relPath} binds ${name}`);
      if (name === 'S') assert.equal(declarations.length, 1, `${relPath} has one unshadowed state import`);
      const owners = [];
      for (const binding of declarations) {
        const declaration = parents.get(binding);
        const scope = declaration && parents.get(declaration);
        assert.ok(binding.type === 'VariableDeclarator' && declaration && declaration.type === 'VariableDeclaration'
          && declaration.kind === 'const' && scope && ['Program', 'BlockStatement'].includes(scope.type)
          && scope.body.includes(declaration), `${relPath} binds ${name} as a const in its actual scope`);
        if (name === 'S') assert.equal(scope.type, 'Program');
        else assert.ok(moduleAlias(binding, fsAliases.has(name) ? 'node:fs' : 'node:path')
          || moduleAlias(binding, fsAliases.has(name) ? 'fs' : 'path'), `${relPath} binds the whole builtin, never a shadow value`);
        owners.push({ declaration, scope });
      }
      aliasScopes.set(name, owners);
    }
    fsAliasCount += fsAliases.size;
    pathAliasCount += pathAliases.size;
    ast.info = { fsAliases, pathAliases, aliasScopes };
  }
  assert.deepEqual(dirnameCaptures, [{ relPath: `${FRAGMENT}.js`, value: '__dirname' }],
    'the family has exactly one Program-level S.__dirname capture, in the logical entry');
  assert.deepEqual(duplicateBindings, [], 'no Program-level `S.<name> = path.join(...)` binding is written twice');
  assert.ok(fsAliasCount > 0 && pathAliasCount > 0, 'the audited family contains builtin reader imports');

  const assertAliasUse = (name, node) => {
    const owners = nodeOwners.get(node).info.aliasScopes.get(name) || [];
    let scope = node;
    while (scope) {
      const bindings = owners.filter((owner) => owner.scope === scope);
      if (bindings.length) {
        assert.equal(bindings.length, 1, `${name} has one nearest lexical binding`);
        assert.ok(bindings[0].declaration.end <= node.start, `${name} is initialized before this read site`);
        return;
      }
      scope = parents.get(scope);
    }
    assert.fail(`${name} is not visible at this actual reader`);
  };

  // --- the product inputs, derived from the emitted readers' own bindings (never their spellings) ---
  const bindingReadCounts = new Map();
  const joinSegments = (node, pathNames) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.name !== 'join' || node.callee.object.type !== 'Identifier') return null;
    if (!pathNames.has(node.callee.object.name)) return null;
    assertAliasUse(node.callee.object.name, node);
    const [base, ...rest] = node.arguments;
    let baseSegments;
    if (base && base.type === 'MemberExpression' && !base.computed && base.object.type === 'Identifier' && base.object.name === 'S'
      && base.property.type === 'Identifier') {
      if (base.property.name === '__dirname') {
        baseSegments = [];
      } else {
        const binding = programBindings.get(base.property.name);
        if (!binding) return null;
        bindingReadCounts.set(base.property.name, (bindingReadCounts.get(base.property.name) || 0) + 1);
        const inner = joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
        if (!inner) return null;
        baseSegments = inner.segments;
      }
    } else {
      return null; // a temp-dir / fixture read: not anchored at the logical entry, never a product input
    }
    const segments = [...baseSegments];
    const dynamicArgs = [];
    for (const argument of rest) {
      if (argument.type === 'Literal' && typeof argument.value === 'string') segments.push(argument.value);
      else if (argument.type === 'Identifier') dynamicArgs.push(argument.name);
      else dynamicArgs.push(null);
    }
    return { segments, dynamicArgs };
  };
  // An anchored read argument is either an inline `path.join(S.__dirname | S.<binding>, ...)` or a bare
  // `S.<binding>` naming one (`S.setupPath`). Both are resolved through the binding the reader really
  // declared -- never through an independent lookalike table of paths.
  const anchoredFrom = (node, pathNames) => {
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.property.name === 'resolve' && node.callee.object.type === 'MemberExpression'
      && !node.callee.object.computed && node.callee.object.property.name === '__require'
      && node.callee.object.object.type === 'Identifier' && node.callee.object.object.name === 'S') {
      assert.ok(node.arguments.length === 1 && node.arguments[0].type === 'Literal' && typeof node.arguments[0].value === 'string');
      const resolved = require('node:module').createRequire(entryAbs).resolve(node.arguments[0].value);
      return { segments: [path.relative(testsDir, resolved)], dynamicArgs: [] };
    }

    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === 'S'
      && node.property.type === 'Identifier') {
      const binding = programBindings.get(node.property.name);
      if (!binding) return null;
      bindingReadCounts.set(node.property.name, (bindingReadCounts.get(node.property.name) || 0) + 1);
      return joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
    }
    return joinSegments(node, pathNames);
  };

  // The parts file retains its original index pin after the direct index read moved
  // to the existing dashboard helper. Authenticate that specific forwarded helper
  // and its rooted calls separately; helper-internal reads are not direct sites.
  // Later moved the worktree gate out of the composed dashboard client into its own classic
  // script (public/js/new-session-worktree-gate.js), so loadWorktreeAvailability reads S.WORKTREE_GATE_SOURCE
  // and this count drops from four to three.
  const dashboardPinOwner = `${FRAGMENT}/parts/01-load-phone.js`;
  const qualifyDashboardPin = () => {
    const writers = [];
    let calls = 0;
    for (const [relPath, ast] of asts) walk(ast, node => {
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument : null;
      if (target?.type === 'MemberExpression' && target.object.name === 'S'
        && (target.computed ? target.property.value : target.property.name) === 'readDashboardClientSource') writers.push({ relPath, node });
      if (relPath !== dashboardPinOwner || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression'
        || node.callee.computed || node.callee.object.name !== 'S' || node.callee.property.name !== 'readDashboardClientSource') return;
      const root = anchoredFrom(node.arguments[0], ast.info.pathAliases);
      assert.ok(node.arguments.length === 1 && root && root.dynamicArgs.length === 0
        && path.resolve(testsDir, ...root.segments) === path.dirname(testsDir), 'the retained dashboard pin uses the real CTM root');
      calls += 1;
    });
    assert.equal(writers.length, 1, 'the forwarded dashboard reader has one immutable owner');
    const { relPath, node } = writers[0];
    const block = parents.get(parents.get(node));
    assert.ok(relPath === `${FRAGMENT}/init/01.js` && node.operator === '=' && !node.left.computed
      && node.right.type === 'MemberExpression' && !node.right.computed && node.right.property.name === 'readDashboardClientSource'
      && block.type === 'BlockStatement' && block.body.length === 2, 'the reader is forwarded by its original import block');
    const declaration = block.body[0];
    const binding = declaration.declarations?.[0];
    assert.ok(declaration.type === 'VariableDeclaration' && declaration.kind === 'const' && declaration.declarations.length === 1
      && binding.id.type === 'Identifier' && node.right.object.name === binding.id.name
      && binding.init.type === 'CallExpression' && binding.init.callee.name === 'require'
      && binding.init.arguments.length === 1 && binding.init.arguments[0].type === 'Literal', 'the forwarding alias is an immutable literal import');
    assert.equal(graphLib.resolveSpecifier(path.join(testsDir, relPath), binding.init.arguments[0].value,
      repoRoot, graphLib.DEFAULT_ROOTS), path.join(testsDir, 'helpers', 'dashboard-client-source.js'));
    assert.equal(calls, 3, 'all three current parts-file dashboard calls preserve the index pin');
  };
  qualifyDashboardPin();

  const perFileDerived = new Map();
  const unresolvedDynamic = [];
  let readSites = 0;
  for (const [relPath, ast] of asts) {
    const { fsAliases, pathAliases } = ast.info;
    const inputs = new Set();
    const sourceRead = frontendReadSites(ast, { filename: path.join(testsDir, relPath), repoRoot });
    walk(ast, (node) => {
      const reader = sourceRead(node);
      if (reader) {
        const entry = reader.argument;
        let join;
        if (entry.type === 'Literal' && typeof entry.value === 'string') {
          assert.ok(!path.isAbsolute(entry.value), `${relPath} uses a literal root-relative reader path`);
          const root = reader.method === 'readLogicalSource' ? repoRoot : path.join(testsDir, '..', 'public');
          join = { segments: [path.relative(testsDir, path.resolve(root, entry.value)).split(path.sep).join('/')], dynamicArgs: [] };
        } else join = anchoredFrom(entry, pathAliases);
        assert.ok(join && join.dynamicArgs.length === 0, `${relPath} reads one concrete anchored product path`);
        readSites += 1;
        inputs.add(path.posix.join(...join.segments));
        return;
      }
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      if (node.callee.property.name !== 'readFileSync') return;
      const object = node.callee.object;
      const inlineFs = object.type === 'CallExpression' && object.callee.type === 'Identifier'
        && object.callee.name === 'require' && object.arguments.length === 1
        && object.arguments[0].type === 'Literal' && ['fs', 'node:fs'].includes(object.arguments[0].value);
      if (!inlineFs && (object.type !== 'Identifier' || !fsAliases.has(object.name))) return;
      if (!inlineFs) assertAliasUse(object.name, node);
      const join = anchoredFrom(node.arguments[0], pathAliases);
      if (!join) return;
      readSites += 1;
      if (join.dynamicArgs.length === 0) { inputs.add(path.posix.join(...join.segments)); return; }
      unresolvedDynamic.push(`${relPath}: ${join.segments.join('/')}`);
    });
    perFileDerived.set(relPath, [...inputs].sort());
  }
  const derived = [...new Set([...perFileDerived.values()].flat())].sort();

  assert.ok(derived.length > 0, 'the emitted readers must read product files through the logical entry directory');
  assert.deepEqual(unresolvedDynamic, [], 'every anchored product read must be a literal path');
  assert.equal(readSites, EXPECTED_READ_SITES, 'the family still reads its product files through exactly the recorded anchored sites');
  for (const input of derived) assert.ok(fs.existsSync(path.join(testsDir, input)), `${input} exists`);
  for (const [name, owner] of Object.entries(BINDING_OWNERS)) {
    const binding = programBindings.get(name);
    assert.ok(binding, `S.${name} must be a Program-level path.join(...) binding`);
    assert.equal(binding.relPath, owner, `S.${name} must be bound in ${owner}`);
    assert.equal(binding.operator, '=', `S.${name} uses an ordinary assignment`);
    assert.ok((bindingReadCounts.get(name) || 0) > 0, `S.${name} must feed at least one real readFileSync call`);
  }

  const declaredOf = (relPath) => digestLib.parseDeclaredInputs(path.join(testsDir, relPath))
    .map((abs) => path.relative(testsDir, abs)).sort();
  // The index.html split (tools/split-file.js --block, plan <project>-public-index.json) runs
  // the ledger, which appends the layout directory to every `@test-inputs:` header that names the split
  // entry. It is a split pin, not a product read, so it is filtered out of the derived comparison and
  // asserted present instead — the same treatment `../lib/lead-model-switch/` gets for its own split.
  const LAYOUT_DIR_TOKEN = '../public/js/index/**';
  const entryAll = declaredOf(`${FRAGMENT}.js`);
  assert.ok(entryAll.includes(LAYOUT_DIR_TOKEN), 'the split pins its layout directory on the logical entry');
  const entryDeclared = entryAll.filter((input) => input !== LAYOUT_DIR_TOKEN);
  assert.deepEqual(entryDeclared, derived,
    `the logical entry must declare exactly the product files its readers read (missing: ${derived.filter((input) => !entryDeclared.includes(input)).join(' ') || 'none'}; extra: ${entryDeclared.filter((input) => !derived.includes(input)).join(' ') || 'none'})`);
  for (const relPath of READER_RELS) {
    const own = declaredOf(relPath).filter((input) => input !== LAYOUT_DIR_TOKEN);
    const ownDerived = [...new Set([...(perFileDerived.get(relPath) || []),
      ...(relPath === dashboardPinOwner ? ['../public/index.html'] : [])])].sort();
    for (const input of ownDerived) assert.ok(own.includes(input), `${relPath} must declare ${input}, which its own AST reads`);
    for (const input of own) assert.ok(derived.includes(input), `${relPath} declares ${input}, which no emitted reader reads`);
    if (ownDerived.length > 0) assert.deepEqual(own, ownDerived, `${relPath} must declare exactly the product files it reads`);
  }

  // --- bounded declaration sensitivity, separate from the full execution graph proof ---
  const entryRel = `packages/ctm/tests/${FRAGMENT}.js`;
  const toRepoRel = (testsRel) => path.posix.normalize(path.relative(repoRoot, path.resolve(testsDir, testsRel)));
  const controlRel = 'packages/ctm/api-prompts.js'; // tracked, and outside the real entry's closure
  const assetRels = derived.map(toRepoRel);
  const world = new Map();
  for (const name of READER_RELS) world.set(`packages/ctm/tests/${name}`, readSource(name));
  // A digest probe needs input identities, not another read of the product files: only the actual reader
  // bytes go in as text, the asset/control identities are synthetic. The layout pin is a directory
  // glob, not a file, so it needs a synthetic identity too — its literal key self-matches the glob.
  const LAYOUT_DIR_ASSET = toRepoRel(LAYOUT_DIR_TOKEN);
  for (const relPath of [...assetRels, LAYOUT_DIR_ASSET, controlRel]) world.set(relPath, `synthetic-input:${relPath}`);
  const gitBlob = (text) => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
  const identities = (map) => new Map([...map].map(([relPath, text]) => [relPath, gitBlob(text)]));
  const FIXED_ASSET = crypto.createHash('sha256').update('declaration-only-assets').digest('hex');
  const memberSet = new Set([entryRelPath, ...resolvedMembers]);
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(READER_RELS.map((name) => `packages/ctm/tests/${name}`))]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    fileTimeoutMs: 60000,
    component: 'ctm',
    resourceClass: ['pure'],
    blobShaOf: identities(map),
    readText: (relPath) => {
      const text = map.get(relPath);
      if (text === undefined) throw new Error(`unexpected digest read: ${relPath}`);
      return text;
    },
    assetDigestFor: () => FIXED_ASSET, // held fixed within each world
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  for (const assetRel of assetRels) {
    const mutated = new Map(world);
    mutated.set(assetRel, `${world.get(assetRel)}\n// ownership mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${assetRel} must move the logical entry's input digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// control mutation\n`);
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
  assert.ok([...identities(world).values()].every((sha) => /^[0-9a-f]{40}$/.test(sha)));
  assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/);
  for (const assetRel of assetRels) {
    const deleted = new Map(world);
    deleted.delete(assetRel);
    assert.throws(() => digestOf(deleted), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND',
      `${assetRel} cannot silently disappear`);
  }
  const stripped = new Map(world);
  for (const member of memberSet) stripped.set(member, stripped.get(member).split('\n')
    .filter((line) => !/^\s*\/\/\s*@test-inputs:/.test(line)).join('\n'));
  const strippedBase = digestOf(stripped);
  for (const assetRel of assetRels) {
    const changed = new Map(stripped);
    changed.set(assetRel, `${stripped.get(assetRel)}\n// stripped-world mutation\n`);
    assert.equal(digestOf(changed), strippedBase, 'without the declarations no target moves this bounded world');
  }
  // Selection uses the same canonical header expansion and actual loader members. These are
  // terminal READ edges only; real executable closure is checked by the separate full-graph proof.
  const targets = new Set(digestLib.declaredTestInputShas(repoRoot, memberSet, {
    blobShaOf: identities(world), readText: (relPath) => {
      assert.ok(world.has(relPath), `unexpected selection read ${relPath}`);
      return world.get(relPath);
    },
  }).map(([relPath]) => relPath));
  const selectedGraph = {
    edges: new Map([[entryRel, new Set(resolvedMembers)]]),
    reverse: new Map(resolvedMembers.map((member) => [member, new Set([entryRel])])),
    readEdges: new Map([[entryRel, targets]]),
    readReverse: new Map([...targets].map((target) => [target, new Set([entryRel])])),
    execEdges: new Map(), execReverse: new Map(), dynamicCounts: new Map(),
  };
  for (const target of assetRels) {
    const selected = graphLib.selectTests(selectedGraph, [target], { tests: [entryRel] });
    assert.ok(selected.selected.has(entryRel), `${target} selects its logical entry`);
    assert.deepEqual(selected.unmapped, []);
  }
  assert.equal(graphLib.selectTests(selectedGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false);
});
