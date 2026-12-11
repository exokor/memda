'use strict';

// a live `sessions` frame that carries userRenamed:true with a title is the title AUTHORITY
// for the active session. A cached Recent / server-search row must never overwrite it, and
// every cached copy is patched through one helper (`_applyTitleToCachedSessionRows`).
//
// The functions under test are sliced out of public/index.html by brace matching (no
// re-implementation) and run in a fresh `node:vm` context whose neighbours are stubs with
// the same observable contract for the fixture data used here (branch-name / label-strip /
// recent-row lookup). public/js/core/session-selectors.js — the ONE title
// renderer — as script source in that same context; the previous client-side precedence chain
// (`_activeTitleFromRecentRow`, `_activeRuntimeTitleLooksUserNamed`) is deleted.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'public', 'index.html');
const HTML = readLogicalSource(INDEX_PATH);
// The sliced functions render through the ONE desktop title renderer, so the sandbox
// must carry the real public/js/core/session-selectors.js (a classic script with no exports).
const SESSION_SELECTORS_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'session-selectors.js'), 'utf8');

const TITLE_HELPER = '_applyTitleToCachedSessionRows';
const RENAME_HELPER = `${TITLE_HELPER}(sessionId, newName, { userRenamed: true })`;
// The older patch spelling; exactly one occurrence (the star toggle) must survive.
const FIND_PATCH = 'allRecentSessions.find(x => x.sessionId === sessionId)';

function fn(name) {
  return extractFunctionSource(HTML, name, { kind: 'function', sourcePath: INDEX_PATH }).text;
}

// The helper is the newer addition. Sliced only when present so the cases exercise the
// real hydration / display-label functions on their own (they never call it) — that is what
// makes the meta-test below a genuine pre-fix reproduction instead of a setup crash.
function titleHelperSource() {
  return HTML.includes(`function ${TITLE_HELPER}(`) ? fn(TITLE_HELPER) : '';
}

// Stubs for the neighbours of the sliced functions. Kept to the semantics the fixtures below
// exercise: a main-less branch, a label strip that is a whitespace collapse, and the shared
// identity matcher for the recent-row lookup. The client precedence chain was deleted, so the
// former `_activeTitleFromRecentRow` / `_activeRuntimeTitleLooksUserNamed` stubs are gone; the
// title logic now comes from the real session-selectors.js loaded below.
const NEIGHBOUR_STUBS = `
function _recentSessionForTabId(id) {
  const lists = [allRecentSessions, _lastServerSearchResults];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    const match = list.find(r => _sessionRowMatchesId(r, id));
    if (match) return match;
  }
  return null;
}
function activeSessionRecentRow(id) { return _recentSessionForTabId(id); }
function activeSessionBranchName() { return ''; }
function stripBranchFromSessionLabel(label, branch) {
  const text = String(label || '').replace(/\\s+/g, ' ').trim();
  const branchText = String(branch || '').trim();
  if (!text || !branchText || branchText === 'main' || branchText === 'master') return text;
  return text === branchText ? '' : text;
}
`;

// Builds a vm sandbox with the cached lists (mutable global arrays, like the browser's
// `let allRecentSessions` / `let _lastServerSearchResults`).
function makeCtx({ recent = [], search = [] } = {}) {
  const ctx = { console, String, Array, Object, Number, Math, RegExp };
  vm.createContext(ctx);
  // The production slices go straight from extractFunctionSource into the vm (executed, not grepped).
  const sliced = ['_pushUniqueSessionId', '_pushSessionIdList', '_pushAgentSessionObjects', '_sessionRowMatchesId']
    .map((name) => extractFunctionSource(HTML, name, { kind: 'function', sourcePath: INDEX_PATH }).text).join('\n');
  vm.runInContext(`${SESSION_SELECTORS_SRC}\n`
    + `${sliced}\n`
    + `${NEIGHBOUR_STUBS}\n`
    + `${titleHelperSource()}\n${fn('_hydrateActiveSessionTitleMetadata')}\n`
    + `${fn('activeSessionDisplayLabel')}\n`
    + 'this._sessionRowMatchesId = _sessionRowMatchesId;\n'
    + `this.${TITLE_HELPER} = typeof ${TITLE_HELPER} === 'function' ? ${TITLE_HELPER} : undefined;\n`
    + 'this._hydrateActiveSessionTitleMetadata = _hydrateActiveSessionTitleMetadata;\n'
    + 'this.activeSessionDisplayLabel = activeSessionDisplayLabel;\n',
  ctx, { filename: INDEX_PATH });
  ctx.allRecentSessions = recent;
  ctx._lastServerSearchResults = search;
  return ctx;
}

test('a live user-renamed title is never overwritten by a cached user-renamed row', () => {
  const row = { sessionId: 's1', title: 'old', userRenamed: true };
  const ctx = makeCtx({ recent: [row] });
  const s = { meta: { title: 'new', label: 'new', userRenamed: true } };
  const changed = ctx._hydrateActiveSessionTitleMetadata('s1', s, row);
  assert.equal(s.meta.title, 'new', 'the live title must survive hydration');
  assert.equal(changed, false, 'hydration must report no change for a live user title');
  assert.equal(s.meta.label, 'new');
});

test('activeSessionDisplayLabel prefers the live user title over a stale cached row', () => {
  const row = { sessionId: 's1', title: 'old', userRenamed: true };
  const ctx = makeCtx({ recent: [row] });
  const s = { meta: { title: 'new', label: 'new', userRenamed: true } };
  assert.equal(ctx.activeSessionDisplayLabel(s, 's1'), 'new');
});

test('a live non-renamed row still takes the user title from recents', () => {
  const row = { sessionId: 's2', title: 'mine', userRenamed: true };
  const ctx = makeCtx({ recent: [row] });
  const s = { meta: { title: '', label: '', userRenamed: false } };
  const changed = ctx._hydrateActiveSessionTitleMetadata('s2', s, row);
  assert.equal(changed, true, 'hydration must still adopt the cached user title');
  assert.equal(s.meta.title, 'mine');
});

test('a cached user view replaces a live generated title, a cached generated view never does', () => {
  // The upgrade direction: the live frame only ever held a generated name, and the rename happened on
  // another surface (rank 50 beats rank 20).
  const userRow = { sessionId: 's9', title: 'renamed elsewhere', userRenamed: true };
  const ctxUp = makeCtx({ recent: [userRow] });
  const live = { meta: { title: 'AI generated name', label: 'AI generated name' } };
  assert.equal(ctxUp._hydrateActiveSessionTitleMetadata('s9', live, userRow), true);
  assert.equal(live.meta.titleView.rank, 50);
  assert.equal(ctxUp.activeSessionDisplayLabel(live, 's9'), 'renamed elsewhere');

  // The guard: an AI-generated cached row must not overwrite the live chrome's own title
  // (tests/rendering/scenarios/active-session-title-sync.spec.js test 1 runs this in a real browser).
  const aiRow = { sessionId: 's9', title: 'AI generated name', aiTitle: 'AI generated name' };
  const ctxDown = makeCtx({ recent: [aiRow] });
  const liveB = { meta: { title: 'example-title', label: 'example-title' } };
  assert.equal(ctxDown._hydrateActiveSessionTitleMetadata('s9', liveB, aiRow), false,
    'a generated cached row must not replace a live title');
  assert.equal(liveB.meta.title, 'example-title');
  assert.equal(ctxDown.activeSessionDisplayLabel(liveB, 's9'), 'example-title');
});

test('the helper patches every cached copy across both lists and counts them', () => {
  const byProvisional = { provisionalId: 'p1', title: 'stale-a', userRenamed: false };
  const other = { sessionId: 'nope', title: 'keep', userRenamed: false };
  const searchRow = { sessionId: 'p1', title: 'stale-b', aiTitle: 'stale-b' };
  const ctx = makeCtx({ recent: [byProvisional, other], search: [searchRow] });

  const changed = ctx._applyTitleToCachedSessionRows('p1', 'x', { userRenamed: true });

  assert.equal(changed, 2, 'both matching rows (one per list) must be counted');
  for (const row of [byProvisional, searchRow]) {
    assert.equal(row.title, 'x');
    assert.equal(row.aiTitle, 'x');
    assert.equal(row.displayTitle, 'x');
    assert.equal(row.userRenamed, true);
    // The rename is carried on the ONE display field — a rank-50 user view — beside the
    // legacy mirrors an older client reads. (Field-by-field: the view is built inside the vm realm, so
    // its prototype is not this file's Object.prototype and a whole-object compare would be realm-bound.)
    const view = row.titleView || {};
    assert.equal(view.text, 'x');
    assert.equal(view.base, 'x');
    assert.equal(view.source, 'user');
    assert.equal(view.rank, 50);
    assert.equal(ctx.titleViewText(row.titleView), 'x', 'the cached view renders the new name');
  }
  assert.equal(other.title, 'keep', 'a non-matching row is untouched');
  assert.equal(other.userRenamed, false);
  assert.equal(other.aiTitle, undefined);
});

test('the helper trims the title, leaves userRenamed alone when not given, and no-ops on empty input', () => {
  const row = { sessionId: 's3', title: 'old', userRenamed: false };
  const ctx = makeCtx({ recent: [row] });

  assert.equal(ctx._applyTitleToCachedSessionRows('s3', '  reverted  '), 1);
  assert.equal(row.title, 'reverted', 'the title must be trimmed');
  assert.equal(row.displayTitle, 'reverted');
  assert.equal(row.userRenamed, false, 'omitting opts.userRenamed must not flip the flag');

  assert.equal(ctx._applyTitleToCachedSessionRows('', 'x', { userRenamed: true }), 0);
  assert.equal(ctx._applyTitleToCachedSessionRows('s3', '   ', { userRenamed: true }), 0);
  assert.equal(ctx._applyTitleToCachedSessionRows('s3', null, { userRenamed: true }), 0);
  assert.equal(row.title, 'reverted', 'a no-op call must not rewrite the row');
});

test('the 5 rename/revert sites route through the helper; only the star site keeps the find-patch', () => {
  const sites = {
    startRenameSession: RENAME_HELPER,
    startRenameReviewTitle: RENAME_HELPER,
    startRenameReviewTabLabel: RENAME_HELPER,
    startRenameRecentSession: RENAME_HELPER,
    onSessionsList: `_applyTitleToCachedSessionRows(sess.id, sess.title, { userRenamed: true })`,
  };
  for (const [name, call] of Object.entries(sites)) {
    const src = fn(name);
    assert.ok(src.includes(call), `${name} must call the shared helper: ${call}`);
    assert.ok(!src.includes(FIND_PATCH), `${name} must not keep the single-row find-patch`);
  }

  const revertSrc = fn('_revertOptimisticRename');
  assert.ok(revertSrc.includes('_applyTitleToCachedSessionRows(sessionId, revertText)'),
    'the revert must route through the helper');
  assert.ok(!/userRenamed\s*:\s*true/.test(revertSrc),
    'the revert must not change the userRenamed flag');
  assert.ok(!revertSrc.includes(FIND_PATCH), 'the revert must not keep the single-row find-patch');

  const occurrences = HTML.split(FIND_PATCH).length - 1;
  assert.equal(occurrences, 1, `only the star toggle may keep the find-patch (found ${occurrences})`);
});

// As revised: the client no longer GUESSES provenance from the title text
// (`_activeRuntimeTitleLooksUserNamed`, deleted). Provenance now travels in the payload —
// `titleView.source`/`rank`, or, for an older payload, the legacy `userRenamed` flag — so a
// generated "<brand> session" title can never be promoted to a user name by matching its spelling.
test('title provenance is rank-based, not text-sniffed', () => {
  assert.ok(!HTML.includes('_activeRuntimeTitleLooksUserNamed'),
    'the client-side text sniffing heuristic must be gone');
  const ctx = makeCtx({});
  for (const title of ['Memda session', 'Memda session', 'MEMDA SESSION', 'memda session']) {
    const view = ctx.legacyTitleView({ title, displayTitle: title });
    assert.notEqual(view.source, 'user', `${title} is generated, not user-named`);
    assert.notEqual(view.rank, 50, `${title} must not take the rank-50 user tier`);
  }
  // The name is shown from the payload's own rank: a provider/agent title (rank 30) survives the
  // "titles off" toggle; an AI/default name (rank <= 20) falls back to the first human message.
  assert.equal(ctx.titleViewText({ text: 'Memda session', base: 'Memda session', prefix: '', source: 'provider_title', rank: 30, fallback: 'first prompt' }, { showTitles: false }),
    'Memda session', 'a provider title is not replaced by the fallback');
  assert.equal(ctx.titleViewText({ text: 'Memda session', base: 'Memda session', prefix: '', source: 'ai_title', rank: 20, fallback: 'first prompt' }, { showTitles: false }),
    'first prompt', 'an AI title yields to the first human message');
  // A real user name travels explicitly — the payload view, or the legacy flag.
  assert.equal(ctx.titleViewText({ text: 'my session', base: 'my session', prefix: '', source: 'user', rank: 50, fallback: 'first prompt' }, { showTitles: false }),
    'my session');
  assert.equal(ctx.legacyTitleView({ title: 'my session', userRenamed: true }).rank, 50);
});

// The codex repair clear keeps its rank
// guard — a rank-50 user row and a rank-40 program row are never cleared. Source-slice only: this
// file needs no database.
test('the codex repair clear keeps its rank<=20 guard (a user/program row is never cleared)', () => {
  const source = readLogicalSource(path.join(ROOT, 'db.js'));
  assert.match(
    source,
    /titleRankSql\('ctm_sessions'\)\}\s*<=\s*20/,
    "the repair clear must keep the `<= 20` guard (a rank-50 user row and a rank-40 program row are never cleared)",
  );
});
