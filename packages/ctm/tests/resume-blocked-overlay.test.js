'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));
const rawHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');


function makeEl(tag) {
  const el = {
    tagName: tag,
    className: '',
    textContent: '',
    children: [],
    parentNode: null,
    onclick: null,
    style: {},
    dataset: {},
    addEventListener() {},
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    insertBefore(child, before) {
      child.parentNode = this;
      const index = this.children.indexOf(before);
      if (index < 0) this.children.push(child); else this.children.splice(index, 0, child);
      return child;
    },
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
      this.parentNode = null;
    },
    setAttribute() {},
    querySelector(selector) {
      const cls = selector.replace(/^:scope > /, '').replace(/^\./, '');
      for (const child of this.children) {
        if (String(child.className || '').split(/\s+/).includes(cls)) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    },
  };
  el.classList = {
    add(...classes) {
      const values = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
      classes.forEach((value) => values.add(value));
      el.className = Array.from(values).join(' ');
    },
    remove(...classes) {
      const removed = new Set(classes);
      el.className = String(el.className || '').split(/\s+/).filter((value) => value && !removed.has(value)).join(' ');
    },
  };
  Object.defineProperty(el, 'firstChild', { get: () => el.children[0] || null });
  Object.defineProperty(el, 'innerHTML', {
    set(value) { if (value === '') el.children = []; },
    get() { return ''; },
  });
  return el;
}

function load(stubs) {
  const copyStart = html.indexOf('const RESUME_BLOCKED_COPY =');
  const copyEnd = html.indexOf('\n};', copyStart) + 3;
  assert.ok(copyStart >= 0 && copyEnd > copyStart);
  const ctx = Object.assign({
    window: {},
    document: { createElement: makeEl },
    clearTimeout() {},
    setTimeout: () => 0,
    state: { sessions: new Map() },
    _clientAgentTypeForSession: () => 'claude',
    _clientAgentCaps: () => ({ label: 'Claude' }),
    _showLoadingOverlay() {},
    _ensureResumeLoadingOverlay() {},
    // The shell is mounted by the presentation store's renderer from the emitted
    // 'resume-blocked' lifecycle; the card painter only paints INTO it. Mirror the mount here.
    _projectSessionLifecycle(s) {
      if (s.container.querySelector('.snapshot-loading-overlay')) return;
      const shell = makeEl('div');
      shell.className = 'snapshot-loading-overlay';
      s.container.appendChild(shell);
    },
    _clearSessionLifecycle() {},
    _renderModelTokenBadgeInto() {},
    _tokenChipTitleSuffix() { return ''; },
    _recordClientCodexPendingNonRunning() {},
    _clearClientCodexPendingNonRunning() {},
    _startFreshSessionForResumeLoading() {},
    setSessionView() {},
    send() {},
  }, stubs || {});
  vm.runInNewContext(
    html.slice(copyStart, copyEnd)
      + [
        '_resumeClientSessionId', '_resumeBlockedAgentLabel', '_clearRestoreRetryNarration',
        '_enterResumingFromBlocked', '_retryBlockedResume', '_openBlockedResumeConversation',
        // the 'removed'-variant copy resolver and its byte formatter, both consumed
        // by _renderResumeBlockedOverlay.
        '_formatResumeBlockedBytes', '_resumeBlockedCopyForMsg',
        // The identity line, the "why" sentence and the collapsed Details row.
        '_resumeBlockedSessionLabel', '_resumeBlockedSessionCwd', '_resumeBlockedFolder',
        '_resumeBlockedIdentity', '_resumeBlockedWhy', '_resumeBlockedDetailLines', '_renderResumeBlockedDetails',
        // The store-aware body and the action buttons the card composes.
        '_resumeStoreCompleteText', '_resumeBlockedIsMissingTranscript', '_resumeBlockedStoredLine',
        '_resumeCheckedRungWord', '_resumeCheckedLine', '_resumeBlockedFactsOf', '_resumeBlockedFactsChanged',
        '_resumeBlockedBodyWithStore', '_resumeBlockedNote', '_resumeBlockedFromStore', '_resumeBlockedRestore',
        '_resumeBlockedButton', '_resumeBlockedLinkButton', '_resumeBlockedActionsFor', '_appendResumeBlockedActions', '_resumeRetryMessage',
        '_clearResumeCheckPending', '_checkBlockedResumeAgain', 'onResumeRetryNoop', '_resumeBlockedRailText',
        '_remountResumeBlockedCard', '_renderResumeBlockedOverlay',
      ].map((name) => extractFunctionSource(html, name, { kind: 'function' }).text).join('\n')
      + '\nthis.render=_renderResumeBlockedOverlay;this.actionsFor=_resumeBlockedActionsFor;this.noop=onResumeRetryNoop;',
    ctx,
  );
  return ctx;
}

test('exit-loop card shows bounded detail and all recovery actions', () => {
  const sent = [];
  const fresh = [];
  const views = [];
  const ctx = load({
    send: (message) => sent.push(message),
    _startFreshSessionForResumeLoading: (session) => fresh.push(session._id || session.id),
    setSessionView: (...args) => views.push(args),
  });
  const container = makeEl('div');
  const session = { _id: 'resume-card', container, term: { cols: 120, rows: 40 } };
  const detail = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'].join('\n');

  assert.equal(ctx.render(session, {
    code: 'resume_exit_loop',
    agentType: 'claude',
    attempts: 3,
    detail,
  }), true);

  const overlay = container.querySelector('.snapshot-loading-overlay');
  assert.match(overlay.querySelector('.snapshot-loading-text').textContent, /Claude exited 3 times/);
  const detailEl = overlay.querySelector('.snapshot-loading-detail');
  assert.doesNotMatch(detailEl.textContent, /one/);
  assert.match(detailEl.textContent, /two[\s\S]*seven/);
  const actions = overlay.querySelector('.snapshot-loading-actions');
  assert.deepEqual(actions.children.map((button) => button.textContent), [
    'Retry now', 'Start fresh here', 'Open Conversation',
  ]);

  actions.children[0].onclick();
  assert.equal(JSON.stringify(sent.filter((m) => m.type !== 'client-diag')), JSON.stringify([{
    type: 'resume-retry', id: 'resume-card', cols: 120, rows: 40, terminalDimsMeasured: false,
  }]));
  actions.children[1].onclick();
  actions.children[2].onclick();
  assert.deepEqual(fresh, ['resume-card']);
  assert.equal(views[0][0], 'resume-card');
  assert.equal(views[0][1], 'conversation');
});

test('legacy codex_no_output maps to the provider-neutral actionable card', () => {
  const ctx = load();
  const container = makeEl('div');
  const session = { _id: 'legacy', container };
  assert.equal(ctx.render(session, { code: 'codex_no_output' }), true);
  assert.match(container.querySelector('.snapshot-loading-text').textContent, /Codex did not respond/);
  assert.equal(container.querySelector('.snapshot-loading-actions').children.length, 3);
});

test('mixed-version no_provider_output maps to the actionable retained-content card', () => {
  const container = makeEl('div');
  const session = { _id: 'mixed-version', container, term: { cols: 120, rows: 40 } };
  const ctx = load();
  assert.equal(ctx.render(session, {
    code: 'no_provider_output',
    agentType: 'claude',
  }), true);
  assert.match(container.querySelector('.snapshot-loading-text').textContent, /did not respond/i);
});

test('blocked resume owns recovery chrome and deferred reconciliation clears stale waking UI', () => {
  const blockedHandler = extractFunctionSource(html, 'onSessionResumeBlocked', { kind: 'function' }).text;
  assert.match(blockedHandler, /_applySessionLifecycleState\(s, 'deferred'\)/);
  assert.match(blockedHandler, /_clearSessionLifecycle\(s, 'park'\)/);
  assert.match(blockedHandler, /_setSessionLifecycleBanner\(s, '', 'deferred'\)/);
  // The lease-shaped 2nd argument
  // is retired -- the ownership re-sync alone revokes input, since `_resumeBlocked` (set above)
  // is folded into `ptyAlive` by the transport-only ownership decision (runtime-12.js).
  assert.match(blockedHandler, /_syncTerminalInputOwnership\(s\)/,
    'the block event must re-sync ownership so ptyAlive:false (via _resumeBlocked) revokes input in the same turn');

  const reconcile = extractFunctionSource(html, '_reconcileSessionLifecycleUi', { kind: 'function' }).text;
  assert.match(reconcile, /else if \(view\.deferred\)/);
  assert.match(reconcile, /_clearSessionLifecycle\(s, 'park'\)/);
  assert.match(reconcile, /_setSessionLifecycleBanner\(s, '', 'deferred'\)/);
});

test('blocked resume synchronously revokes a previously writable terminal without clearing pixels', () => {
  const events = [];
  const session = {
    _id: 'blocked-live-lease',
    container: {},
    retainedPixels: 'do-not-clear',
    term: { options: { disableStdin: false } },
  };
  const ctx = {
    state: { sessions: new Map([[session._id, session]]) },
    clearTimeout() {},
    _applySessionLifecycleState(s, lifecycle) { events.push(['lifecycle', lifecycle]); },
    _clearSessionLifecycle() {},
    _setSessionLifecycleBanner() {},
    _clearSessionRestoreUiState() {},
    // re-derive disableStdin from the ownership decision's ptyAlive fact (s._resumeBlocked
    // folded in by runtime-12.js's _terminalInputOwnershipForSession) -- the call no longer
    // passes a lease-shaped argument.
    _syncTerminalInputOwnership(s) {
      assert.equal(s._resumeBlocked, true, 'blocked authority must be installed before ownership sync');
      const ptyAlive = s._exited !== true && s._resumeBlocked !== true;
      s.term.options.disableStdin = !ptyAlive;
      events.push(['input', !ptyAlive === false]);
    },
    _renderResumeBlockedOverlay() { return true; },
    onSessionRestoreFailed() { assert.fail('known blocked state should render its canonical card'); },
  };
  vm.runInNewContext(
    extractFunctionSource(html, '_clearRestoreRetryNarration', { kind: 'function' }).text + '\n'
      + extractFunctionSource(html, '_resumeBlockedFactsOf', { kind: 'function' }).text + '\n'
      + extractFunctionSource(html, 'onSessionResumeBlocked', { kind: 'function' }).text
      + '\nthis.handle = onSessionResumeBlocked;',
    ctx,
  );

  ctx.handle({ id: session._id, code: 'no_provider_output', message: 'Provider did not respond' });

  assert.equal(session.term.options.disableStdin, true);
  assert.equal(session.retainedPixels, 'do-not-clear');
  assert.equal(session._resumeBlocked, true);
  assert.equal(JSON.stringify(events), JSON.stringify([
    ['lifecycle', 'deferred'],
    ['input', false],
  ]));
});

// A Check again in flight is not a new block. The render consumes _resumeCheckPending, so the handler must
// read it BEFORE rendering; a store-rung answer to a re-check must not re-apply the Conversation surface.
function loadStoreReblock(pending) {
  const surfaceCalls = [];
  const session = { _id: 'p1', container: {}, term: { options: {} }, _resumeBlocked: true, _resumeBlockedRung: 'fresh', _resumeCheckPending: pending };
  const state = { sessions: new Map([['p1', session]]), activeTab: 'p1' };
  const ctx = {
    state, clearTimeout() {},
    _applySessionLifecycleState() {}, _clearSessionLifecycle() {}, _setSessionLifecycleBanner() {}, _clearSessionRestoreUiState() {}, _syncTerminalInputOwnership() {},
    _renderResumeBlockedOverlay(s) { s._resumeCheckPending = false; return true; },
    onSessionRestoreFailed() { assert.fail('the card rendered'); },
    _sessionSurfacePreference: () => '',
    applySessionSurfacePreference: (id) => surfaceCalls.push(id),
  };
  vm.runInNewContext(
    ['_clearRestoreRetryNarration', '_resumeBlockedFactsOf', 'onSessionResumeBlocked']
      .map((name) => extractFunctionSource(html, name, { kind: 'function' }).text).join('\n') + '\nthis.handle = onSessionResumeBlocked;',
    ctx,
  );
  return { ctx, surfaceCalls };
}

test('a store-rung re-block that answers a pending Check again does not re-apply the surface preference', () => {
  const { ctx, surfaceCalls } = loadStoreReblock(true);
  ctx.handle({ id: 'p1', code: 'missing_claude_transcript', resumeRung: 'store', agentType: 'claude' });
  assert.deepEqual(surfaceCalls, []);
});

test('the same store-rung transition with no Check again pending still re-applies the surface preference once', () => {
  const { ctx, surfaceCalls } = loadStoreReblock(false);
  ctx.handle({ id: 'p1', code: 'missing_claude_transcript', resumeRung: 'store', agentType: 'claude' });
  assert.deepEqual(surfaceCalls, ['p1']);
});

// The 'removed' localHistory variant for the two
// missing-transcript codes gets its own dynamic title/body (built from msg.lastSeenBytes/
// lastSeenAt/trashPath/originalPath) instead of the static RESUME_BLOCKED_COPY entry. The
// 'never_seen' case (or no localHistory at all -- e.g. an older server) must render byte-for-byte
// what it always has.
function loadWithAgentLabels() {
  return load({
    _clientAgentCaps: (agentType) => (agentType === 'codex' ? { label: 'Codex' } : { label: 'Claude' }),
  });
}

test("missing_codex_rollout + localHistory 'removed' on the fresh rung says CTM saved none of it and names the size/date", () => {
  const ctx = loadWithAgentLabels();
  const container = makeEl('div');
  const session = { _id: 'codex-removed', container };

  assert.equal(ctx.render(session, {
    code: 'missing_codex_rollout',
    agentType: 'codex',
    localHistory: 'removed',
    resumeRung: 'fresh',
    lastSeenBytes: 27611265,
    lastSeenAt: '2026-09-13T12:00:00.000Z',
    storeTurns: { human: 0, total: 0, known: true },
  }), true);

  const text = container.querySelector('.snapshot-loading-text').textContent;
  assert.equal(text.split('\n')[0], "Codex can't find this session's transcript, and CTM saved none of it.");
  assert.match(text, /CTM last saw it on 9\/13\/2026 \(26\.3 MB\); it was removed outside CTM\./);
  assert.doesNotMatch(text, /transcript trash/, 'no trashPath was given, so no trash sentence');
  // The card names its subject first.
  assert.match(container.querySelector('.resume-blocked-identity').textContent, /^Session · Codex · last active 9\/13\/2026$/);
});

test("missing_claude_transcript + localHistory 'removed' + a trashPath keeps the paths in the Details row only", () => {
  const ctx = loadWithAgentLabels();
  const container = makeEl('div');
  const session = { _id: 'claude-removed-trashed', container };
  const trashPath = '/Users/example-x/.memda/data/transcript-trash/20260916T041100Z-abc/claude-projects/id.jsonl';
  const originalPath = '/Users/example-x/.claude/projects/-repo/id.jsonl';

  assert.equal(ctx.render(session, {
    code: 'missing_claude_transcript',
    agentType: 'claude',
    localHistory: 'removed',
    resumeRung: 'trash',
    lastSeenBytes: 1024,
    lastSeenAt: '2026-09-13T00:00:00.000Z',
    storeTurns: { human: 0, total: 0, known: true },
    trashPath,
    originalPath,
  }), true);

  const text = container.querySelector('.snapshot-loading-text').textContent;
  assert.equal(text.split('\n')[0], "Claude can't find this session's transcript, but CTM kept a copy.");
  assert.match(text, /Restore puts it back where Claude looks for it and resumes the session\./);
  // Never a path, never "move it back", never "press Check again" in the card copy.
  assert.doesNotMatch(text, /\/Users\//);
  assert.doesNotMatch(text, /move it back|press Check again|Retry will work/);
  assert.equal(container.querySelector('.resume-blocked-detail-transcript').textContent, `Transcript: ${originalPath}`);
  assert.equal(container.querySelector('.resume-blocked-detail-copy').textContent, `Copy: ${trashPath}`);
  assert.doesNotMatch(container.querySelector('.resume-blocked-identity').textContent, /\/Users\//);
});

test("missing_claude_transcript with localHistory 'never_seen' says CTM never saw it here", () => {
  const ctx = loadWithAgentLabels();
  const container1 = makeEl('div');
  assert.equal(ctx.render({ _id: 'never-seen', container: container1 }, {
    code: 'missing_claude_transcript',
    localHistory: 'never_seen', resumeRung: 'fresh',
  }), true);
  const text1 = container1.querySelector('.snapshot-loading-text').textContent;
  assert.equal(text1.split('\n')[0], "Claude can't find this session's transcript, and CTM saved none of it.");
  assert.match(text1, /CTM never saw it on this machine\./);
  assert.match(text1, /Claude Code deletes transcripts older than its retention period, 30 days by default\./);
  assert.doesNotMatch(text1, /different machine|another machine/);

  const container2 = makeEl('div');
  assert.equal(ctx.render({ _id: 'codex-never-seen', container: container2 }, {
    code: 'missing_codex_rollout', agentType: 'codex', localHistory: 'never_seen', resumeRung: 'fresh',
  }), true);
  const text2 = container2.querySelector('.snapshot-loading-text').textContent;
  assert.equal(text2.split('\n')[0], "Codex can't find this session's transcript, and CTM saved none of it.");
  assert.match(text2, /CTM never saw it on this machine\./);
  assert.doesNotMatch(text2, /Claude Code deletes/, 'the Codex copy omits the Claude retention parenthetical');
  assert.doesNotMatch(text2, /different machine|another machine/);

  // With NO recorded local-history fact the card claims nothing -- the "why" is empty, so the body
  // falls back to the rung's own sentence instead of inventing "CTM never saw it".
  const container3 = makeEl('div');
  assert.equal(ctx.render({ _id: 'no-field-at-all', container: container3 }, {
    code: 'missing_codex_rollout', agentType: 'codex', resumeRung: 'fresh',
  }), true);
  const text3 = container3.querySelector('.snapshot-loading-text').textContent;
  assert.equal(text3.split('\n')[0], "Codex can't find this session's transcript, and CTM saved none of it.");
  assert.equal(text3.split('\n')[1], 'There is nothing to resume.');
  assert.doesNotMatch(text3, /never saw it|cached conversation history|different machine|another machine/);
});

test("rung restore with localHistory 'never_seen' does not claim another machine and keeps the rung line", () => {
  const ctx = loadWithAgentLabels();
  const container = makeEl('div');
  assert.equal(ctx.render({ _id: 'rung-never-seen', container }, {
    code: 'missing_claude_transcript', agentType: 'claude', localHistory: 'never_seen', resumeRung: 'restore',
    storeTurns: { human: 2, total: 4, known: true },
    coverage: { turnsTotal: 2, turnsIncluded: 2, storeComplete: 'yes' },
  }), true);
  const text = container.querySelector('.snapshot-loading-text').textContent;
  assert.doesNotMatch(text, /different machine|another machine/);
  // The RUNG decides the headline, never the local-history word.
  assert.equal(text.split('\n')[0], "Claude can't find this session's transcript, but CTM kept a copy.");
  assert.match(text, /Restore puts it back where Claude looks for it and resumes the session\./);
  assert.match(text, /CTM never saw it on this machine\./);
  assert.equal(container.querySelector('.resume-blocked-detail-copy').textContent, 'Copy: CTM archive');
});

test('an unknown rung with localHistory never_seen is never a different-machine claim', () => {
  const ctx = loadWithAgentLabels();
  const container = makeEl('div');
  assert.equal(ctx.render({ _id: 'no-rung', container }, {
    code: 'missing_claude_transcript', localHistory: 'never_seen',
  }), true);
  const text = container.querySelector('.snapshot-loading-text').textContent;
  assert.equal(text.split('\n')[0], "CTM couldn't check this session's history.");
  assert.match(text, /The check did not finish\./);
  assert.doesNotMatch(text, /different machine|another machine/);
});

// ---- One card for both missing-transcript codes -----------------------------------------

const COVERAGE = { turnsTotal: 40, turnsIncluded: 12, storeComplete: 'yes' };
const labels = (container) => container.querySelector('.snapshot-loading-actions').children.map((b) => b.textContent);

test('missing transcript card: rung text, restore primary for an archived copy, no store', () => {
  const ctx = load({});
  const container = makeEl('div');
  assert.equal(ctx.render({ _id: 'card-restore', container }, {
    code: 'missing_codex_rollout', agentType: 'codex', resumeRung: 'restore', coverage: COVERAGE, offerStoreFirst: false,
    storeTurns: { human: 5, total: 12, known: true },
  }), true);
  const text = container.querySelector('.snapshot-loading-text').textContent;
  assert.equal(text.split('\n')[0], "Claude can't find this session's transcript, but CTM kept a copy.");
  assert.match(text, /Restore puts it back where Claude looks for it and resumes the session\./);
  assert.deepEqual(labels(container), [
    'Restore and resume', 'Start fresh here', 'Open Conversation',
  ]);
  const buttons = container.querySelector('.snapshot-loading-actions').children;
  assert.match(buttons[0].className, /primary/);
  assert.doesNotMatch(buttons[1].className, /primary/);
  assert.match(buttons[2].className, /resume-blocked-link/);
});

test('offerStoreFirst makes the store button primary and first; Retry now second', () => {
  const ctx = load({});
  const container = makeEl('div');
  ctx.render({ _id: 'card-big', container }, {
    code: 'missing_codex_rollout', agentType: 'codex', resumeRung: 'store', coverage: COVERAGE, offerStoreFirst: true,
  });
  assert.deepEqual(labels(container), ['Resume from stored history', 'Retry now', 'Open Conversation']);
  const buttons = container.querySelector('.snapshot-loading-actions').children;
  assert.match(buttons[0].className, /primary/);
  assert.doesNotMatch(buttons[1].className, /primary/);
});

test('the store rung reads the coverage tail and offers exactly two buttons plus the link', () => {
  const ctx = load({});
  const container = makeEl('div');
  ctx.render({ _id: 'card-store', container }, {
    code: 'missing_codex_rollout', agentType: 'codex', resumeRung: 'store', coverage: COVERAGE,
    storeTurns: { human: 5, total: 12, known: true },
  });
  const text = container.querySelector('.snapshot-loading-text').textContent;
  assert.equal(text.split('\n')[0], "Claude can't find this session's transcript, and CTM has no copy of the file.");
  assert.match(text, /CTM saved 5 prompts \(12 turns\) of the conversation; Claude can start from them, the stored copy is complete\./);
  assert.deepEqual(labels(container), ['Resume from stored history', 'Start fresh here', 'Open Conversation']);
});

test('rung fresh offers one primary button and renders no disabled button', () => {
  const ctx = load({});
  const container = makeEl('div');
  ctx.render({ _id: 'card-fresh', container }, {
    code: 'missing_claude_transcript', agentType: 'claude', resumeRung: 'fresh', storeTurns: { human: 0, total: 0, known: true },
  });
  assert.match(container.querySelector('.snapshot-loading-text').textContent, /CTM never saw it on this machine\.|There is nothing to resume\./);
  assert.deepEqual(labels(container), ['Start fresh here']);
  const buttons = container.querySelector('.snapshot-loading-actions').children;
  assert.match(buttons[0].className, /primary/);
  assert.ok(buttons.every((b) => b.disabled !== true));
});

test('other blocked codes keep the three original buttons', () => {
  const ctx = load({});
  const container = makeEl('div');
  ctx.render({ _id: 'card-exit', container }, { code: 'resume_exit_loop', agentType: 'claude', attempts: 2 });
  assert.deepEqual(labels(container), ['Retry now', 'Start fresh here', 'Open Conversation']);
});

test('Resume from stored history posts the provider and launches the new agent session in a new tab', async () => {
  const calls = [];
  const launched = [];
  const ctx = load({
    fetch: async (url, init) => { calls.push([url, JSON.parse(init.body)]); return { ok: true, json: async () => ({ agentSessionId: 'new-agent', cwd: '/repo' }) }; },
    _launchResumedAgentSession: (...args) => launched.push(args),
    _clientNormalizeAgentType: (value) => value,
    toast() { assert.fail('no toast on success'); },
  });
  const container = makeEl('div');
  ctx.render({ _id: 'card-go', container, meta: { title: 'Rider app' } }, {
    code: 'missing_codex_rollout', agentType: 'codex', resumeRung: 'store', coverage: COVERAGE,
  });
  const button = container.querySelector('.snapshot-loading-actions').children.find((b) => b.textContent === 'Resume from stored history');
  await button.onclick();
  assert.deepEqual(calls, [['/api/session/resume-from-store', { ctmSessionId: 'card-go', provider: 'codex' }]]);
  assert.deepEqual(launched, [['codex', 'new-agent', '/repo', 'Rider app', 'card-go']], 'the card resumes the SAME CTM session in place');
});

// The restore rung's primary action is ONE restore-then-retry, whichever rung button
// carries it. It POSTs the restore endpoint, and only on success re-sends the native resume.
test('Restore and resume POSTs restore-transcript, then sends resume-retry on success', async () => {
  const calls = [];
  const sent = [];
  const ctx = load({
    fetch: async (url, init) => { calls.push([url, JSON.parse(init.body)]); return { ok: true, json: async () => ({ restored: true }) }; },
    send: (message) => sent.push(message),
  });
  const container = makeEl('div');
  ctx.render({ _id: 'card-restore-ok', container }, {
    code: 'missing_claude_transcript', agentType: 'claude', resumeRung: 'restore',
  });
  const restore = container.querySelector('.snapshot-loading-actions').children.find((b) => b.textContent === 'Restore and resume');
  await restore.onclick();
  assert.deepEqual(calls, [['/api/session/restore-transcript', { ctmSessionId: 'card-restore-ok', provider: 'claude' }]]);
  const wire = sent.filter((m) => m.type !== 'client-diag');
  assert.equal(wire.length, 1, 'exactly one resume-retry after a finished restore');
  assert.equal(wire[0].type, 'resume-retry');
  assert.equal(wire[0].id, 'card-restore-ok');
  assert.equal(container.querySelector('.snapshot-loading-restore-note'), null);
});

test('Restore and resume shows the honest not_implemented message and does not retry', async () => {
  const calls = [];
  const sent = [];
  const ctx = load({
    fetch: async (url, init) => { calls.push([url, JSON.parse(init.body)]); return { ok: false, json: async () => ({ error: 'not_implemented', message: 'Restore lands with the archive work' }) }; },
    send: (message) => sent.push(message),
  });
  const container = makeEl('div');
  ctx.render({ _id: 'card-restore-go', container }, {
    code: 'missing_claude_transcript', agentType: 'claude', resumeRung: 'restore',
  });
  const restore = container.querySelector('.snapshot-loading-actions').children.find((b) => b.textContent === 'Restore and resume');
  await restore.onclick();
  assert.deepEqual(calls, [['/api/session/restore-transcript', { ctmSessionId: 'card-restore-go', provider: 'claude' }]]);
  assert.equal(container.querySelector('.snapshot-loading-restore-note').textContent, 'Restore lands with the archive work');
  assert.deepEqual(sent.filter((m) => m.type !== 'client-diag'), []);
});

// Resume from the Recent list has no tab yet (the server sends `resume-blocked`, never
// `created`). The handler must mount a tab through the shape helper, activate it, and render the card.
test('resume-blocked for an id with no tab mounts the tab, activates it, and renders the card', () => {
  const calls = [];
  const state = { sessions: new Map(), tabOrder: [], activeTab: null };
  const ctx = {
    state,
    clearTimeout() {},
    _recentSessionForTabId: () => ({ label: 'Recent label', cwd: '/w/recent', agent: 'claude' }),
    _ensureTerminalSessionClientShape(id, meta) {
      calls.push(['shape', id, meta]);
      state.sessions.set(id, { _id: id, container: {}, meta });
      return state.sessions.get(id);
    },
    saveTabOrder() { calls.push(['saveTabOrder']); },
    activateTab(id) { state.activeTab = id; calls.push(['activate', id]); },
    _applySessionLifecycleState() {},
    _clearSessionLifecycle() {},
    _setSessionLifecycleBanner() {},
    _clearSessionRestoreUiState() {},
    _syncTerminalInputOwnership() {},
    _renderResumeBlockedOverlay(s, m) { calls.push(['render', s._id, m.code]); return true; },
    onSessionRestoreFailed() { assert.fail('the card rendered'); },
  };
  vm.runInNewContext(
    ['_clearRestoreRetryNarration', '_resumeBlockedFactsOf', '_mountResumeBlockedSession', 'onSessionResumeBlocked']
      .map((name) => extractFunctionSource(html, name, { kind: 'function' }).text).join('\n')
      + '\nthis.handle = onSessionResumeBlocked;',
    ctx,
  );

  ctx.handle({ id: 'no-tab', code: 'missing_claude_transcript', rung: 'restore', agentType: 'claude' });

  assert.equal(state.sessions.has('no-tab'), true);
  assert.equal(state.activeTab, 'no-tab');
  assert.deepEqual(state.tabOrder, ['no-tab']);
  assert.equal(state.sessions.get('no-tab')._resumeBlocked, true);
  assert.equal(calls.find((c) => c[0] === 'shape')[2].label, 'Recent label');
  assert.deepEqual(calls.find((c) => c[0] === 'render'), ['render', 'no-tab', 'missing_claude_transcript']);
});

test('_launchResumedAgentSession carries the CTM id only when given (card in place; desktop fork new tab)', () => {
  const sent = [];
  const ctx = { send: (m) => sent.push(m), _clientResumeSpecFor: (p, id) => ({ cmd: p, args: ['--resume', id] }), state: { _desktopForkMap: { d1: { forkSessionId: 'fork-1', cwd: '/w' } } } };
  const sources = ['_launchResumedAgentSession', 'resumeDesktopFork']
    .map((name) => extractFunctionSource(html, name, { kind: 'function' }).text).join('\n');
  vm.runInNewContext(sources + '\nthis.launch=_launchResumedAgentSession;this.desktop=resumeDesktopFork;', ctx);
  ctx.launch('opencode', 'new-agent', '/repo', 'Title', 'ctm-1');
  assert.equal(sent[0].id, 'ctm-1');
  assert.deepEqual(sent[0].args, ['--resume', 'new-agent']);
  ctx.desktop('d1', 'Fork');
  assert.equal(sent[1].id, undefined);
  assert.equal(sent[1].type, 'create');
});

// ---- (resume-blocked card truth): the card is a pure function of the facts --------------------

const MATRIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'resume-blocked-card-matrix.json'), 'utf8'));

test('card matrix: every (code, origin, localHistory, rung, storeTurns) renders its title, actions and primary', () => {
  const ctx = loadWithAgentLabels();
  for (const row of MATRIX) {
    const container = makeEl('div');
    const agentType = row.msg.code === 'missing_codex_rollout' ? 'codex' : 'claude';
    assert.equal(ctx.render({ _id: row.key, container }, { ...row.msg, agentType }), true, row.key);
    const text = container.querySelector('.snapshot-loading-text').textContent;
    assert.ok(text.startsWith(row.expect.title), `${row.key}: title ${text.split('\n')[0]}`);
    if (row.msg.origin !== 'other_instance') assert.doesNotMatch(text, /different machine|another machine/, row.key);
    const buttons = container.querySelector('.snapshot-loading-actions').children;
    assert.deepEqual(buttons.map((b) => b.textContent), row.expect.labels, row.key);
    assert.equal(buttons.filter((b) => /primary/.test(b.className)).map((b) => b.textContent).join(), row.expect.primary, row.key);
    assert.ok(buttons.every((b) => b.disabled !== true), `${row.key}: no disabled button`);
  }
});

// ---- No row of the truth table may show a path, a file instruction, or more
// than two real buttons; "Check again" is offered only on the unknown rung, which is the only rung whose
// failure mode a re-check can fix.
test('every matrix row keeps paths out of the card, at most two buttons + one link, one primary', () => {
  const ctx = loadWithAgentLabels();
  const missing = new Set(['missing_claude_transcript', 'missing_codex_rollout']);
  for (const row of MATRIX) {
    const container = makeEl('div');
    const agentType = row.msg.code === 'missing_codex_rollout' ? 'codex' : 'claude';
    assert.equal(ctx.render({ _id: row.key, container }, { ...row.msg, agentType }), true, row.key);
    const surface = [
      container.querySelector('.resume-blocked-identity')?.textContent || '',
      container.querySelector('.snapshot-loading-text')?.textContent || '',
      container.querySelector('.resume-blocked-details')?.textContent || '',
    ].join('\n');
    const buttons = container.querySelector('.snapshot-loading-actions').children;
    const real = buttons.filter((b) => !/resume-blocked-link/.test(b.className));
    const links = buttons.filter((b) => /resume-blocked-link/.test(b.className));
    assert.ok(buttons.length > 0, row.key);
    // Only a missing-transcript card is budgeted: its rung holds at most two buttons plus one
    // link. A non-missing code keeps today's list exactly, so it is excluded here.
    if (missing.has(row.msg.code)) {
      assert.ok(real.length <= 2, `${row.key}: ${real.length} buttons`);
      assert.equal(real.filter((b) => /primary/.test(b.className)).length, 1, `${row.key}: exactly one primary button`);
      assert.ok(links.length <= 1, `${row.key}: at most one link`);
      assert.ok(real.every((b) => b.textContent !== 'Open Conversation'), `${row.key}: Open Conversation is a link, not a button`);
      // The rule is an implication: a missing-transcript card may only OFFER the re-check on the unknown
      // rung -- the unknown rung is the only one whose failure mode a re-check can fix.
      if (real.some((b) => b.textContent === 'Check again')) assert.equal(row.msg.resumeRung, '', row.key);
      // A path is something the Details row may hold; the identity line, title and body must stay clean.
      const visible = [container.querySelector('.resume-blocked-identity')?.textContent || '',
        container.querySelector('.snapshot-loading-text')?.textContent || ''].join('\n');
      assert.doesNotMatch(visible, /(?:^|[\s·(])\//, `${row.key}: no path on the card face`);
      assert.doesNotMatch(visible, /move it back|press Check again|Retry will work/, row.key);
    }
  }
});

// ---- The identity line is the ONE place the card names what it is talking about ----
test('the branches tuple renders the identity line first and keeps every path out of the card face', () => {
  const ctx = loadWithAgentLabels();
  const session = {
    _id: 'branches', container: makeEl('div'),
    meta: { title: 'branches', cwd: '/Users/example-u/ws/project' },
  };
  assert.equal(ctx.render(session, {
    code: 'missing_codex_rollout', agentType: 'codex', localHistory: 'removed', resumeRung: 'trash',
    trashReason: 'archived', trashedAt: '2026-10-22T04:09:51.838Z',
    trashPath: '/x/trash/r.jsonl', originalPath: '/x/codex/r.jsonl', lastSeenBytes: 76339679,
    storeTurns: { human: 10, total: 11, known: true },
  }), true);
  const identity = session.container.querySelector('.resume-blocked-identity').textContent;
  assert.ok(identity.startsWith('branches · Codex'), identity);
  assert.equal(identity, 'branches · Codex · ~/ws/project');
  const text = session.container.querySelector('.snapshot-loading-text').textContent;
  const title = text.split('\n')[0];
  const body = text.split('\n').slice(1).join('\n');
  assert.equal(title, "Codex can't find this session's transcript, but CTM kept a copy.");
  assert.match(body, /CTM's archiver moved it on/);
  for (const [what, value] of [['identity', identity], ['title', title], ['body', body]]) {
    assert.ok(!value.includes('/x/'), `${what} must not carry a fixture path: ${value}`);
    assert.doesNotMatch(value, /(?:^|[\s·(])\//, `${what} must not carry a /-rooted path: ${value}`);
  }
  const buttons = session.container.querySelector('.snapshot-loading-actions').children;
  assert.deepEqual(buttons.filter((b) => !/resume-blocked-link/.test(b.className)).map((b) => b.textContent), ['Restore and resume', 'Start fresh here']);
  assert.deepEqual(buttons.filter((b) => /resume-blocked-link/.test(b.className)).map((b) => b.textContent), ['Open Conversation']);
  // The paths live in the collapsed Details row, written with textContent only.
  const details = session.container.querySelector('.resume-blocked-details');
  assert.equal(details.children[0].textContent, 'Details');
  // Identity first, then the headline, then the actions, and the disclosure last.
  const order = session.container.querySelector('.snapshot-loading-overlay').children
    .map((child) => String(child.className || '').split(/\s+/)[0]);
  assert.equal(order[0], 'resume-blocked-identity', order.join(','));
  assert.equal(order[1], 'snapshot-loading-text', order.join(','));
  assert.ok(order.indexOf('snapshot-loading-actions') < order.indexOf('resume-blocked-details'), order.join(','));
  assert.equal(session.container.querySelector('.resume-blocked-detail-transcript').textContent, 'Transcript: /x/codex/r.jsonl');
  assert.equal(session.container.querySelector('.resume-blocked-detail-copy').textContent, 'Copy: /x/trash/r.jsonl');
});

test('identity line: the folder collapses the home prefix and the date is omitted when unknown', () => {
  const ctx = loadWithAgentLabels();
  const withDate = { _id: 'a', container: makeEl('div'), meta: { title: 'deploy fix', cwd: '/Users/example-u/ws/project' } };
  ctx.render(withDate, {
    code: 'missing_claude_transcript', agentType: 'claude', resumeRung: 'fresh',
    lastSeenAt: '2026-10-19T12:00:00.000Z',
  });
  assert.equal(withDate.container.querySelector('.resume-blocked-identity').textContent,
    `deploy fix · Claude · ~/ws/project · last active ${new Date('2026-10-19T12:00:00.000Z').toLocaleDateString()}`);

  const bare = { _id: 'b', container: makeEl('div') };
  ctx.render(bare, { code: 'missing_codex_rollout', agentType: 'codex', resumeRung: 'fresh' });
  assert.equal(bare.container.querySelector('.resume-blocked-identity').textContent, 'Session · Codex');

  const projectPath = { _id: 'c', container: makeEl('div'), title: 'row title', meta: { projectPath: '/Users/example-u/ws/other' } };
  ctx.render(projectPath, { code: 'missing_claude_transcript', agentType: 'claude', resumeRung: 'fresh' });
  assert.equal(projectPath.container.querySelector('.resume-blocked-identity').textContent, 'row title · Claude · ~/ws/other');
});

test('card matrix is exhaustive and every row has an action', () => {
  const ctx = loadWithAgentLabels();
  const expected = new Set();
  for (const code of ['missing_claude_transcript', 'missing_codex_rollout']) {
    for (const origin of ['this_instance', 'other_instance', 'unknown']) {
      for (const lh of ['removed', 'never_seen', 'unknown']) {
        for (const rung of ['restore', 'trash', 'store', 'fresh', '']) {
          for (const bucket of ['none', 'some', 'unknown']) expected.add([code, origin, lh, rung, bucket].join('|'));
        }
      }
    }
  }
  // A non-missing preflight code now carries ladder facts too, so the matrix covers
  // agent_cli_not_found on this instance with an empty localHistory, every rung, and the same buckets.
  for (const rung of ['native', 'store', '']) {
    for (const bucket of ['none', 'some', 'unknown']) {
      expected.add(['agent_cli_not_found', 'this_instance', '', rung, bucket].join('|'));
    }
  }
  assert.equal(MATRIX.length, 279);
  assert.deepEqual(new Set(MATRIX.map((row) => row.key)), expected);
  for (const row of MATRIX) assert.ok(ctx.actionsFor(row.msg).length > 0, row.key);
});

// ---- The rebuild is offered only when the ladder
// says the native transcript is gone -----------------------------------------------------------------

const MISSING_CODES = new Set(['missing_claude_transcript', 'missing_codex_rollout']);
// The rungs that MEAN "the original is still on this machine".
const AUTHORITY_PRESENT_RUNGS = new Set(['native', 'restore', 'trash']);

test('no matrix row offers "Resume from stored history" while the native transcript exists', () => {
  const ctx = loadWithAgentLabels();
  let mayOffer = 0;
  for (const row of MATRIX) {
    const msg = { ...row.msg, agentType: row.msg.code === 'missing_codex_rollout' ? 'codex' : 'claude' };
    const offers = ctx.actionsFor(msg).some((action) => action.id === 'store');
    const rung = String(msg.resumeRung || '');
    const forbidden = !MISSING_CODES.has(msg.code)
      || (AUTHORITY_PRESENT_RUNGS.has(rung) && msg.offerStoreFirst !== true);
    if (forbidden) {
      assert.equal(offers, false, `${row.key}: no store rebuild while the original transcript exists`);
    } else {
      mayOffer += 1;
    }
  }
  assert.ok(mayOffer > 0, 'the walk is not vacuous: some row is allowed to offer the rebuild');
});

test('a native rung with a missing transcript leads with Resume and offers no store', () => {
  const ctx = load({});
  const actions = ctx.actionsFor({
    code: 'missing_claude_transcript', resumeRung: 'native', storeTurns: { human: 3, total: 6, known: true },
  });
  assert.deepEqual([...actions.map((action) => action.label)], ['Resume', 'Start fresh here']);
  assert.deepEqual([...actions.filter((action) => action.primary).map((action) => action.id)], ['retry']);
});

test('a non-missing code never offers the store rebuild, even with stored prompts', () => {
  const ctx = load({});
  const actions = ctx.actionsFor({
    code: 'resume_exit_loop', resumeRung: 'restore', storeTurns: { human: 2, total: 4, known: true },
  });
  assert.deepEqual([...actions.map((action) => action.label)], ['Retry now', 'Start fresh here', 'Open Conversation']);
});

test('rung restore and trash drop the store rebuild and keep Restore and resume primary', () => {
  const ctx = load({});
  for (const rung of ['restore', 'trash']) {
    const actions = ctx.actionsFor({
      code: 'missing_claude_transcript', resumeRung: rung, storeTurns: { human: 5, total: 12, known: true },
    });
    // The rung can restore itself, so "Check again" is gone and the third option is a link.
    assert.deepEqual([...actions.map((action) => action.label)], [
      'Restore and resume', 'Start fresh here', 'Open Conversation',
    ], rung);
    assert.deepEqual([...actions.filter((action) => !action.link).map((action) => action.label)], [
      'Restore and resume', 'Start fresh here',
    ], rung);
    assert.equal(actions[0].primary, true, rung);
    assert.equal(actions[0].id, 'restore', rung);
    assert.equal(actions[2].link, true, rung);
    // No stored prompts at all: nothing for "Open Conversation" to show, so the link is dropped.
    const bare = ctx.actionsFor({
      code: 'missing_claude_transcript', resumeRung: rung, storeTurns: { human: 0, total: 0, known: true },
    });
    assert.deepEqual([...bare.map((action) => action.label)], ['Restore and resume', 'Start fresh here'], rung);
  }
});

test('Check again sends resume-retry without the loading cover, then a resume-retry-noop stamps Details', () => {
  const sent = [];
  const covers = [];
  const ctx = load({ send: (m) => sent.push(m), _showLoadingOverlay: () => covers.push('cover') });
  const container = makeEl('div');
  const session = { _id: 'check-1', container, term: { cols: 100, rows: 30 }, _resumeBlockedFacts: { resumeRung: '' } };
  ctx.state.sessions.set('check-1', session);
  ctx.render(session, { code: 'missing_claude_transcript', agentType: 'claude', resumeRung: '', storeTurns: { human: 0, total: 0, known: true } });
  const button = container.querySelector('.snapshot-loading-actions').children.find((b) => b.textContent === 'Check again');
  button.onclick();
  assert.equal(button.textContent, 'Checking\u2026');
  assert.equal(JSON.stringify(sent.filter((m) => m.type !== 'client-diag')), JSON.stringify([{ type: 'resume-retry', id: 'check-1', cols: 100, rows: 30, terminalDimsMeasured: false }]));
  assert.deepEqual(covers, [], 'no loading cover mounted');
  assert.equal(session._resumeCheckPending, true);
  ctx.noop({ type: 'resume-retry-noop', id: 'check-1', checkedAt: '2026-10-07T10:00:00.000Z' });
  assert.equal(button.textContent, 'Check again');
  assert.equal(session._resumeCheckPending, false);
  // The stamp lives in the Details row, never in the card body.
  assert.doesNotMatch(container.querySelector('.snapshot-loading-text').textContent, /Checked /);
  assert.match(container.querySelector('.resume-blocked-detail-checked').textContent, /^Checked .*: could not read stored history$/);
});

test('Check again answered by a fresh resume-blocked re-renders the card with the Checked stamp in Details', () => {
  const ctx = load({});
  const container = makeEl('div');
  const session = { _id: 'check-2', container, term: {} };
  ctx.state.sessions.set('check-2', session);
  const msg = { code: 'missing_claude_transcript', agentType: 'claude', resumeRung: '', storeTurns: { human: 0, total: 0, known: true }, checkedAt: '2026-10-07T10:00:00.000Z' };
  ctx.render(session, msg);
  container.querySelector('.snapshot-loading-actions').children.find((b) => b.textContent === 'Check again').onclick();
  ctx.render(session, msg);
  assert.equal((container.querySelector('.resume-blocked-detail-checked').textContent.match(/Checked /g) || []).length, 1);
  assert.match(container.querySelector('.resume-blocked-detail-checked').textContent, /: could not read stored history$/);
  assert.equal(session._resumeCheckPending, false);
  assert.ok(container.querySelector('.snapshot-loading-actions').children.every((b) => b.textContent !== 'Checking\u2026'));
});

test('sessions-list projection re-renders the card when only checkedAt changes', () => {
  const facts = {};
  vm.runInNewContext(
    extractFunctionSource(html, '_resumeBlockedFactsOf', { kind: 'function' }).text + '\n'
      + extractFunctionSource(html, '_resumeBlockedFactsChanged', { kind: 'function' }).text
      + '\nthis.of=_resumeBlockedFactsOf;this.changed=_resumeBlockedFactsChanged;',
    facts,
  );
  const base = {
    resumeRung: 'fresh', origin: 'this_instance', localHistory: 'never_seen', checkedAt: 'T1', storeTurns: { human: 0, total: 0, known: true },
  };
  const prev = facts.of(base);
  assert.equal(facts.changed(prev, { ...base }), false);
  assert.equal(facts.changed(prev, { ...base, checkedAt: 'T2' }), true);
  assert.equal(facts.changed(prev, { ...base, storeTurns: { human: 1, total: 2, known: true } }), true);
  assert.equal(facts.changed(prev, { ...base, origin: 'other_instance' }), true);
  assert.equal(facts.changed(null, base), true);
  const wiring = rawHtml.slice(rawHtml.indexOf('const projectionChanged = !existing._resumeBlocked'), rawHtml.indexOf('onSessionResumeBlocked(blockedPayload)'));
  assert.match(wiring, /_resumeBlockedFactsChanged\(existing\._resumeBlockedFacts, blockedPayload\)/);
  assert.match(rawHtml, /checkedAt: sess\.resumeBlockedCheckedAt \|\| ''/);
});

// Every lifecycle cover is a terminal-surface affordance. These two tests drive the
// REAL renderer (_applySessionLifecycleCover) and banner writer over a minimal lifecycle store.
const CtmLifecycleCoverRender = require('../public/js/lifecycle-cover-render.js');

function loadSurface(id) {
  const view = { value: 'terminal' };
  const store = new Map();
  const container = makeEl('div');
  const session = { _id: id, id, container, term: { cols: 100, rows: 30 } };
  const sessions = new Map([[id, session]]);
  const views = [];
  const timers = [];
  const ctx = load({
    state: { sessions },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    CtmLifecycleCoverRender,
    _terminalLifecycleOverlaySuppressed: () => view.value !== 'terminal',
    _paintSessionLifecycleCard() {},
    setSessionView: (...args) => { views.push(args); view.value = args[1]; },
    _projectSessionLifecycle(s, lifecycle) { ctx.repaint(s._id, lifecycle); },
    _presentationStore: {
      getSessionState: (sid) => ({ lifecycle: store.get(sid) || 'active' }),
      updateSessionPresentation: (sid) => ctx.repaint(sid, store.get(sid) || 'active'),
    },
  });
  ctx.store = store;
  ctx.timers = timers;
  ctx.view = view;
  ctx.views = views;
  vm.runInContext(
    'const LIFECYCLE_COVER_CLASS = { loading: "snapshot-loading-overlay", "resume-blocked": "snapshot-loading-overlay", degraded: "snapshot-loading-overlay", parking: "session-lifecycle-overlay", parked: "session-lifecycle-overlay", waking: "session-lifecycle-overlay" };\n'
      + ['_applySessionLifecycleCover', '_lifecycleBannerFamily', '_setSessionLifecycleBanner']
        .map((name) => extractFunctionSource(rawHtml, name, { kind: 'function' }).text).join('\n')
      + '\nthis.repaint = (sid, lifecycle) => { _presentationStoreSet(sid, lifecycle); _applySessionLifecycleCover(sid, { cover: { kind: "lifecycle" } }, { lifecycle, detail: null }); };',
    Object.assign(ctx, { _presentationStoreSet: (sid, lifecycle) => store.set(sid, lifecycle) }),
  );
  return { ctx, session, container, sessions };
}

function overlaysOf(container) { return container.children.filter((c) => /snapshot-loading-overlay|session-lifecycle-overlay/.test(c.className)); }
function railsOf(container) { return container.children.filter((c) => /session-lifecycle-banner/.test(c.className)); }

const SURFACE_MSG = { id: 'sf', code: 'missing_claude_transcript', resumeRung: 'fresh', storeTurns: { human: 0, total: 0, known: true }, origin: 'this_instance', localHistory: 'never_seen', agentType: 'claude' };

test('round trip: card -> Conversation (no cover, rail line) -> terminal (same card, same buttons)', () => {
  const { ctx, session, container } = loadSurface('sf');
  session._resumeBlocked = true;
  assert.equal(ctx.render(session, SURFACE_MSG), true);
  const first = overlaysOf(container);
  assert.equal(first.length, 1);
  const labels = (el) => el.querySelector('.snapshot-loading-actions').children.map((b) => b.textContent);
  const beforeLabels = labels(first[0]);
  const beforeTitle = first[0].querySelector('.snapshot-loading-text').textContent;
  const primaryOf = (el) => el.querySelector('.snapshot-loading-actions').children.filter((b) => /\bprimary\b/.test(b.className)).map((b) => b.textContent);
  const beforePrimary = primaryOf(first[0]);
  assert.equal(beforePrimary.length, 1);

  ctx.view.value = 'conversation';
  ctx.repaint('sf', 'resume-blocked');
  assert.equal(overlaysOf(container).length, 0, 'no cover off the terminal');
  const rails = railsOf(container);
  assert.equal(rails.length, 1);
  assert.equal(rails[0].dataset.lifecycleState, 'resume-blocked');
  assert.equal(rails[0].textContent, beforeTitle.split('\n')[0]);
  assert.equal(rails[0].children[0].textContent, 'Resume options');
  assert.equal(ctx.render(session, SURFACE_MSG), true, 'a withheld card is represented by the rail line, never the red banner');

  rails[0].children[0].onclick();
  assert.equal(JSON.stringify(ctx.views.pop()), JSON.stringify(['sf', 'terminal', { remember: false }]));
  ctx.repaint('sf', 'resume-blocked');
  assert.equal(ctx._remountResumeBlockedCard(session), true);
  const back = overlaysOf(container);
  assert.equal(back.length, 1);
  assert.equal(railsOf(container).length, 0);
  assert.deepEqual(labels(back[0]), beforeLabels);
  assert.deepEqual(primaryOf(back[0]), beforePrimary, 'the primary action is unchanged');
  assert.equal(back[0].querySelector('.snapshot-loading-text').textContent, beforeTitle);
});

test('round trip with a store rung: the card returns with the same buttons and the store action primary', () => {
  const { ctx, session, container } = loadSurface('sf');
  session._resumeBlocked = true;
  const msg = { ...SURFACE_MSG, resumeRung: 'store', storeTurns: { human: 3, total: 7, known: true } };
  assert.equal(ctx.render(session, msg), true);
  const labels = () => overlaysOf(container)[0].querySelector('.snapshot-loading-actions').children.map((b) => b.textContent);
  const before = labels();
  assert.equal(before[0], 'Resume from stored history');
  ctx.view.value = 'conversation';
  ctx.repaint('sf', 'resume-blocked');
  assert.equal(overlaysOf(container).length, 0);
  ctx.view.value = 'terminal';
  ctx.repaint('sf', 'resume-blocked');
  ctx._remountResumeBlockedCard(session);
  assert.deepEqual(labels(), before);
});

test('an unknown rung never reads as empty: Check again leads, Start fresh is not primary, the checked line says it could not read', () => {
  const ctx = loadWithAgentLabels();
  const container = makeEl('div');
  const msg = { code: 'missing_claude_transcript', agentType: 'claude', origin: 'this_instance', localHistory: 'unknown', resumeRung: '', storeTurns: { human: 0, total: 0, known: false }, checkedAt: '2026-10-07T10:00:00.000Z' };
  assert.equal(ctx.render({ _id: 'u1', container }, msg), true);
  const text = container.querySelector('.snapshot-loading-text').textContent;
  assert.equal(text.split('\n')[0], "CTM couldn't check this session's history.");
  assert.match(text, /The check did not finish\./);
  assert.doesNotMatch(text, /nothing to resume/);
  const buttons = container.querySelector('.snapshot-loading-actions').children;
  assert.deepEqual(buttons.map((b) => b.textContent), ['Check again', 'Start fresh here']);
  assert.deepEqual(buttons.filter((b) => /primary/.test(b.className)).map((b) => b.textContent), ['Check again']);
});

test('refresh-storm: 50 sessions-list projections while on Conversation keep 0 covers and exactly one rail line; terminal shows one card', () => {
  const { ctx, session, container } = loadSurface('sf');
  session._resumeBlocked = true;
  ctx.render(session, SURFACE_MSG);
  ctx.view.value = 'conversation';
  ctx.repaint('sf', 'resume-blocked');
  const start = rawHtml.indexOf('const blockedId = _resumeClientSessionId(existing);');
  const end = rawHtml.indexOf("} else if (existing._resumeBlocked && existing._resumeBlockedCode === 'restore_retries_exhausted')", start);
  assert.ok(start > 0 && end > start, 'the sessions-list resume-blocked branch must stay discoverable');
  const branch = rawHtml.slice(start, end).replace(/\}\s*$/, '');
  const run = vm.runInContext(`(function (existing, blockedPayload) { ${branch} })`, ctx);
  for (let i = 0; i < 50; i++) {
    run(session, { ...SURFACE_MSG });
    assert.equal(overlaysOf(container).length, 0, `projection ${i}: no cover mounted off the terminal`);
  }
  assert.equal(railsOf(container).length, 1);
  ctx.view.value = 'terminal';
  ctx.repaint('sf', 'resume-blocked');
  ctx._remountResumeBlockedCard(session);
  assert.equal(overlaysOf(container).length, 1);
  assert.equal(railsOf(container).length, 0);
});

test('a Check again in flight survives a Conversation round trip; the noop is still its answer, exactly once', () => {
  const { ctx, session, container } = loadSurface('sf');
  session._resumeBlocked = true;
  // "Check again" is offered only when the check itself could not answer (rung '').
  ctx.render(session, { ...SURFACE_MSG, resumeRung: '' });
  const card = () => overlaysOf(container)[0];
  const buttons = () => card().querySelector('.snapshot-loading-actions').children;
  buttons().find((b) => b.textContent === 'Check again').onclick();
  assert.equal(session._resumeCheckPending, true);
  assert.ok(buttons().some((b) => b.textContent === 'Checking\u2026'));

  ctx.view.value = 'conversation';
  ctx.repaint('sf', 'resume-blocked');
  ctx.view.value = 'terminal';
  ctx.repaint('sf', 'resume-blocked');
  assert.equal(ctx._remountResumeBlockedCard(session), true);
  assert.equal(session._resumeCheckPending, true, 'a remount is not the answer');
  assert.ok(buttons().some((b) => b.textContent === 'Checking\u2026'));
  assert.doesNotMatch(card().querySelector('.snapshot-loading-text').textContent, /Checked /);

  // The 15 s timeout must reset the LIVE (post-remount) button, not the detached original.
  assert.equal(ctx.timers.length, 1);
  ctx.timers[0]();
  assert.equal(session._resumeCheckPending, false);
  assert.ok(buttons().some((b) => b.textContent === 'Check again'));
  assert.ok(!buttons().some((b) => b.textContent === 'Checking\u2026'));
  // Re-arm to prove the noop path is still the answer after the remount.
  buttons().find((b) => b.textContent === 'Check again').onclick();
  ctx.noop({ id: 'sf', checkedAt: '2026-10-07T00:00:00Z' });
  assert.equal(session._resumeCheckPending, false);
  assert.doesNotMatch(card().querySelector('.snapshot-loading-text').textContent, /Checked /);
  const text = card().querySelector('.resume-blocked-detail-checked').textContent;
  assert.equal((text.match(/Checked /g) || []).length, 1);
  assert.ok(buttons().some((b) => b.textContent === 'Check again'));
  assert.ok(!buttons().some((b) => b.textContent === 'Checking\u2026'));
});

// The card's copy is keyed on the server's `transcriptState`. A file
// deleted HERE and a file living on machine X must never share a sentence, and the machine that has it
// is named. These call the pure resolver directly; `_renderResumeBlockedOverlay` is covered just below.
test('on_other_machine names the origin host and splits on whether that host can copy to us', () => {
  const ctx = loadWithAgentLabels();
  const base = { code: 'missing_claude_transcript', agentType: 'claude', transcriptState: 'on_other_machine', originHostname: 'box-a' };
  const peer = ctx._resumeBlockedCopyForMsg(null, { ...base, originIsPeer: true });
  assert.equal(peer.title, 'This session was created on box-a.');
  assert.equal(peer.body, 'Its Claude transcript is there. CTM copies it here once the session has exited there.');
  const stranger = ctx._resumeBlockedCopyForMsg(null, { ...base, originIsPeer: false });
  assert.equal(stranger.title, 'This session was created on box-a.');
  assert.equal(stranger.body, 'Its Claude transcript is there, and this machine is not syncing with it.');
  // No host name on the message: never a dangling "created on ." -- the card falls back to a word.
  assert.equal(ctx._resumeBlockedCopyForMsg(null, { ...base, originHostname: '' }).title, 'This session was created on another machine.');
});

test('deleted_here and on_other_machine render different titles (the whole point of the state word)', () => {
  const ctx = loadWithAgentLabels();
  const deleted = ctx._resumeBlockedCopyForMsg(null, {
    code: 'missing_codex_rollout', agentType: 'codex', transcriptState: 'deleted_here', origin: 'this_instance',
    localHistory: 'removed', resumeRung: 'fresh', lastSeenBytes: 2048, lastSeenAt: '2026-10-17T00:00:00.000Z',
  });
  const elsewhere = ctx._resumeBlockedCopyForMsg(null, {
    code: 'missing_codex_rollout', agentType: 'codex', transcriptState: 'on_other_machine', origin: 'other_instance', originHostname: 'box-a',
  });
  assert.equal(deleted.title, "Codex can't find this session's transcript, and CTM saved none of it.");
  assert.equal(elsewhere.title, 'This session was created on box-a.');
  assert.notEqual(deleted.title, elsewhere.title);
  assert.doesNotMatch(elsewhere.title, /deleted/);
  assert.doesNotMatch(deleted.title, /created on/);
});

// The copy objects are built inside the vm realm, so a host-realm literal is never reference-equal;
// round-trip through JSON to compare VALUES (the same form the wire gives the browser).
function copyOf(ctx, msg) {
  return JSON.parse(JSON.stringify(ctx._resumeBlockedCopyForMsg(null, msg)));
}

test('copy_pending and deleted_after_copy say what is happening and what CTM cannot know', () => {
  const ctx = loadWithAgentLabels();
  const msg = { code: 'missing_codex_rollout', agentType: 'codex', originHostname: 'box-a' };
  assert.deepEqual(copyOf(ctx, { ...msg, transcriptState: 'copy_pending' }), {
    tone: 'info', identity: 'Session \u00b7 Codex', title: 'Copying this session\'s transcript from box-a\u2026', body: 'Resume will work once the copy completes.',
  });
  assert.deepEqual(copyOf(ctx, { ...msg, transcriptState: 'deleted_after_copy' }), {
    tone: 'info', identity: 'Session \u00b7 Codex', title: "This session's transcript was deleted from this machine.",
    body: 'It was copied here from box-a; CTM does not know whether box-a still has it.',
  });
  // never_seen and unknown keep the legacy branches untouched (the title no longer depends on them).
  const neverSeen = ctx._resumeBlockedCopyForMsg(null, {
    code: 'missing_codex_rollout', agentType: 'codex', transcriptState: 'never_seen', origin: 'this_instance', localHistory: 'never_seen', resumeRung: 'fresh',
  });
  assert.equal(neverSeen.title, "Codex can't find this session's transcript, and CTM saved none of it.");
  assert.match(neverSeen.body, /^CTM never saw it on this machine\./);
  const unknown = ctx._resumeBlockedCopyForMsg(null, {
    code: 'missing_codex_rollout', agentType: 'codex', transcriptState: 'unknown', origin: 'this_instance', localHistory: 'removed', resumeRung: 'fresh',
    lastSeenBytes: 1024, lastSeenAt: '2026-10-17T12:00:00.000Z',
  });
  assert.equal(unknown.title, "Codex can't find this session's transcript, and CTM saved none of it.");
  assert.match(unknown.body, /CTM last saw it on 10\/17\/2026 \(1 KB\); it was removed outside CTM\./);
});

test('an older server (no transcriptState on the message) keeps the legacy copy byte-identical', () => {
  const ctx = loadWithAgentLabels();
  const legacy = copyOf(ctx, { code: 'missing_claude_transcript', agentType: 'claude', origin: 'other_instance' });
  assert.deepEqual(legacy, {
    tone: 'info', identity: 'Session \u00b7 Claude', title: 'This session was created on another CTM instance.', body: 'Its Claude transcript lives there.',
  });
  // The same message WITH a state switches to the new copy; the legacy branch is reachable only without one.
  const stated = ctx._resumeBlockedCopyForMsg(null, {
    code: 'missing_claude_transcript', agentType: 'claude', origin: 'other_instance', transcriptState: 'on_other_machine', originHostname: 'box-a',
  });
  assert.notDeepEqual(stated, legacy);
});

test('the rendered card shows the origin host, not "another CTM instance"', () => {
  const ctx = loadWithAgentLabels();
  const container = makeEl('div');
  assert.equal(ctx.render({ _id: 'peer-session', container }, {
    code: 'missing_claude_transcript', agentType: 'claude', origin: 'other_instance', transcriptState: 'on_other_machine',
    originHostname: 'box-a', originIsPeer: true, localHistory: 'unknown', resumeRung: '',
  }), true);
  const text = container.querySelector('.snapshot-loading-text').textContent;
  assert.match(text, /^This session was created on box-a\./);
  assert.match(text, /CTM copies it here once the session has exited there\./);
  assert.doesNotMatch(text, /another CTM instance/);
});

// (real browser, /ctm-dev): the overlay is pointer-events:none, so every
// interactive child of the card must opt back in -- the Details summary inherited `none` and a real click
// fell through to the xterm canvas (elementsFromPoint hit CANVAS.xterm-link-layer), so Details never opened.
test('every interactive piece of the resume-blocked card re-enables pointer events over the pass-through overlay', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const ruleBody = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = css.match(new RegExp(`(?:^|[},\\s])${escaped}\\s*\\{([^}]*)\\}`));
    assert.ok(m, `app.css must carry a rule for ${selector}`);
    return m[1];
  };
  assert.match(ruleBody('.snapshot-loading-overlay'), /pointer-events:\s*none/, 'precondition: the overlay passes clicks through');
  for (const selector of ['.snapshot-loading-actions', '.resume-blocked-details']) {
    assert.match(ruleBody(selector), /pointer-events:\s*auto/, `${selector} must set pointer-events:auto or its clicks reach the terminal`);
  }
});
