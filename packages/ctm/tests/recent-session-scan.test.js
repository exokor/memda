'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { scanRecentSessions } = require('../lib/recent-session-scan');
const RecentActiveIdentityIndex = require('../public/js/recent-active-identity-index');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

test('recent-session scan preserves discovery semantics off the main request path', () => {
  const scan = scanRecentSessions({
    homeDir: '/tmp/test-home',
    limit: 50,
    sessionUtils: {
      getAllSessionFiles: () => [{ filePath: '/tmp/a.jsonl', projectPath: '/p', projectEntry: 'p' }],
      parseSessionFile: () => ({ sessionId: 'claude-1', title: 'Claude' }),
    },
    sessionHistory: {
      listCodexSessionsFromRollouts: () => [{ id: 'codex-1', cwd: '/p', updated_at: 2, created_at: 1, first_user_message: 'hello' }],
      normalizeCodexRecentThreadRows: (rows) => rows,
    },
  });
  assert.deepEqual(scan.recentSessions.map((row) => row.sessionId), ['claude-1', 'codex-1']);
  assert.equal(scan.recentSessions[1].agent, 'codex');
});

test('force recent-session rescan never enumerates or parses transcripts in the HTTP handler', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('async function apiRecentSessions');
  const end = source.indexOf('\n// Session IDs are UUIDs', start);
  const handler = source.slice(start, end);
  assert.match(handler, /_scheduleRecentSessionsFullRescan\(limit\)/);
  assert.doesNotMatch(handler, /getAllSessionFiles\(|parseSessionFile\(|listCodexSessionsFromRollouts\(/);
});

// --- renderRecentSessions used to be O(R * A) -- every
// recent row re-scanned every active session via recentSessionActiveInfo's
// inline loop, calling activeSessionIdentityIds(activeId, active) up to R
// times per active session (measured on primary: 3,387,186
// _sessionRowMatchesId calls for R=200, A=47). public/js/recent-active-
// identity-index.js (RecentActiveIdentityIndex) makes the active-session scan
// O(A) instead: ONE pass over state.sessions building identityId -> {id,
// label, ordinal}, and each recent row does an O(ids-per-row) index lookup
// against it.
//
// These tests exercise that pure module directly with counting fakes for
// identityIdsFor (today's activeSessionIdentityIds) -- a counting fake is the
// sanctioned stand-in, because "loading these functions in a test is impractical
// from index.html" -- plus one real-source vm test (below) that loads the
// ACTUAL index.html functions (recentSessionActiveInfo, buildActiveIdentity-
// Index, activeSessionIdentityIds, recentSessionIdentityIds, and every
// identity-id helper they call) to prove the indexed path returns the exact
// SAME answer as the legacy no-index loop, not just that the abstracted
// algorithm is correct in isolation.

function activeIdsFor(activeId, active) {
  const ids = [activeId];
  if (active && active.providerResumeId) ids.push(active.providerResumeId);
  return ids;
}

function labelFor(activeId) { return activeId; }

// recentIds mirrors today's recentSessionIdentityIds(s): s.id, s.providerResumeId,
// s.providerResumeIds[], deduped -- reimplemented here (not calling the real
// function) because this half of the suite is testing the pure index module in
// isolation, independent of index.html's DOM/session-search plumbing.
function recentIdsFor(row) {
  const ids = [];
  const push = (value) => {
    const clean = String(value || '').trim();
    if (clean && !ids.includes(clean)) ids.push(clean);
  };
  push(row.id);
  push(row.providerResumeId);
  for (const value of (row.providerResumeIds || [])) push(value);
  return ids;
}

function legacyActiveInfo(activeEntries, recentIds) {
  const recentIdSet = new Set(recentIds);
  for (const [activeId, active] of activeEntries) {
    const ids = activeIdsFor(activeId, active);
    if (!ids.some((id) => recentIdSet.has(id))) continue;
    return { id: activeId, label: labelFor(activeId, active) };
  }
  return null;
}

// activeCount active sessions active-0..active-(n-1) (state.sessions order =
// ordinal), each identified by its own id plus a distinct providerResumeId
// ('resume-i'). recentCount recent rows recent-0..recent-(m-1): row 0 is a
// deliberate TWO-WAY collision (matches active-2 AND, if activeCount allows,
// active-5 -- listed in the row's OWN ids as resume-5 first, resume-2
// second, so a naive "first id in this row's list" pick would get it wrong);
// rows 1..activeCount-1 each match exactly one active session 1:1; every row
// from activeCount on (including always the LAST row) matches none.
function buildFixture(activeCount, recentCount) {
  const activeEntries = [];
  for (let i = 0; i < activeCount; i += 1) {
    activeEntries.push(['active-' + i, { providerResumeId: 'resume-' + i }]);
  }
  const recentRows = [];
  for (let j = 0; j < recentCount; j += 1) {
    let providerResumeId = '';
    let providerResumeIds = [];
    if (j === 0) {
      if (activeCount > 5) providerResumeId = 'resume-5';
      if (activeCount > 2) providerResumeIds = ['resume-2'];
    } else if (j < activeCount) {
      providerResumeId = 'resume-' + j;
    }
    recentRows.push({ id: 'recent-' + j, providerResumeId, providerResumeIds });
  }
  return { activeEntries, recentRows };
}

test('call budget: buildActiveIdentityIndex calls identityIdsFor exactly once per active session, never once per recent row', () => {
  const { activeEntries, recentRows } = buildFixture(47, 200);
  let calls = 0;
  const counted = (activeId, active) => { calls += 1; return activeIdsFor(activeId, active); };
  const index = RecentActiveIdentityIndex.buildActiveIdentityIndex(activeEntries, counted, labelFor);
  assert.equal(calls, 47, 'exactly one identityIdsFor call per active session while building the index');
  for (const row of recentRows) RecentActiveIdentityIndex.lookupActiveIdentity(index, recentIdsFor(row));
  assert.equal(calls, 47, 'looking up all 200 recent rows against the prebuilt index makes zero further identityIdsFor calls (was up to R*A = 9,400 pre-change)');
});

test('scaling meta-test: identityIdsFor call count scales with active-session count only, never with recent-row count', () => {
  const small = buildFixture(47, 200);
  let smallCalls = 0;
  RecentActiveIdentityIndex.buildActiveIdentityIndex(small.activeEntries, (id, a) => { smallCalls += 1; return activeIdsFor(id, a); }, labelFor);

  const big = buildFixture(100, 400); // A x2.13, R x2 -- a legacy O(R*A) loop would need ~4.26x the calls
  let bigCalls = 0;
  RecentActiveIdentityIndex.buildActiveIdentityIndex(big.activeEntries, (id, a) => { bigCalls += 1; return activeIdsFor(id, a); }, labelFor);

  assert.equal(smallCalls, 47);
  assert.equal(bigCalls, 100);
  const ratio = bigCalls / smallCalls;
  assert.ok(ratio <= 2.2, `expected identityIdsFor calls to scale <=2.2x per <=2.13x growth in active-session count, got ${ratio}x (${smallCalls} -> ${bigCalls})`);
});

test('equivalence: indexed lookup matches the legacy first-active-in-state.sessions-order scan for every row, including a two-way collision and a no-match row', () => {
  const { activeEntries, recentRows } = buildFixture(47, 200);
  const index = RecentActiveIdentityIndex.buildActiveIdentityIndex(activeEntries, activeIdsFor, labelFor);
  for (const row of recentRows) {
    const recentIds = recentIdsFor(row);
    const indexed = RecentActiveIdentityIndex.lookupActiveIdentity(index, recentIds);
    const legacy = legacyActiveInfo(activeEntries, recentIds);
    assert.deepEqual(indexed, legacy, `row ${row.id}: indexed=${JSON.stringify(indexed)} legacy=${JSON.stringify(legacy)}`);
  }
  // Row 0's own ids list resume-5 (-> active-5, ordinal 5) before resume-2
  // (-> active-2, ordinal 2); the correct answer is the smallest ordinal,
  // active-2, not whichever id happens to appear first in the row's own list.
  const collisionIds = recentIdsFor(recentRows[0]);
  assert.deepEqual(RecentActiveIdentityIndex.lookupActiveIdentity(index, collisionIds), { id: 'active-2', label: 'active-2' });
  const lastRow = recentRows[recentRows.length - 1];
  assert.equal(lastRow.providerResumeId, '', 'sanity: the last fixture row carries no matching identity');
  assert.equal(RecentActiveIdentityIndex.lookupActiveIdentity(index, recentIdsFor(lastRow)), null);
});

// Loads the REAL index.html functions (via the shared source-slice helper,
// same technique as tests/session-search-degraded-status.test.js and
// tests-integration/active-session-collapse.test.js) into a vm context, so
// this proves the actual wiring -- not just the abstracted algorithm above --
// preserves recentSessionActiveInfo's exact pre-change answer.
function loadRealRecentActiveInfoContext() {
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const names = [
    '_pushUniqueSessionId', '_pushSessionIdList', '_pushAgentSessionObjects',
    '_sessionRowMatchesId', '_recentSessionForTabId', '_sessionAgentSessionIds',
    '_sessionProviderResumeId', '_activeSessionLabel', 'recentSessionIdentityIds',
    'activeSessionIdentityIds', 'buildActiveIdentityIndex', 'recentSessionActiveInfo',
  ];
  const source = names.map((name) => extractFunctionSource(html, name, { kind: 'function' }).text).join('\n\n');
  const context = {
    RecentActiveIdentityIndex,
    state: { sessions: new Map() },
    allRecentSessions: [],
    _lastServerSearchResults: [],
  };
  vm.createContext(context);
  new vm.Script(source, { filename: 'index.html#recent-active-info' }).runInContext(context);
  return context;
}

test('real-source equivalence: recentSessionActiveInfo(s, index) matches recentSessionActiveInfo(s) exactly', () => {
  const context = loadRealRecentActiveInfoContext();
  for (let i = 0; i < 5; i += 1) {
    context.state.sessions.set('active-' + i, { sessionId: 'active-' + i, providerResumeId: 'resume-' + i });
  }
  context.allRecentSessions = [
    { id: 'recent-0', providerResumeId: 'resume-2', providerResumeIds: ['resume-0'] }, // collision: active-0 (ordinal 0) wins over active-2
    { id: 'recent-1', providerResumeId: 'resume-1' },
    { id: 'recent-2', providerResumeId: 'resume-3' },
    { id: 'recent-3', providerResumeId: 'no-match' },
  ];
  // results cross the vm realm boundary, so plain-object literals from THIS
  // (outer) realm would never structurally-equal them under deepStrictEqual
  // (different [[Prototype]]) even with identical fields -- normalize both
  // sides to outer-realm plain objects/null first.
  const plain = (info) => (info ? { id: info.id, label: info.label } : null);
  const legacyResults = context.allRecentSessions.map((row) => plain(context.recentSessionActiveInfo(row)));
  const index = context.buildActiveIdentityIndex();
  const indexedResults = context.allRecentSessions.map((row) => plain(context.recentSessionActiveInfo(row, index)));
  assert.deepEqual(indexedResults, legacyResults, 'indexed path must return byte-identical answers to the legacy no-index loop');
  assert.deepEqual(legacyResults[0], { id: 'active-0', label: 'active-0' });
  assert.deepEqual(legacyResults[1], { id: 'active-1', label: 'active-1' });
  assert.deepEqual(legacyResults[2], { id: 'active-3', label: 'active-3' });
  assert.equal(legacyResults[3], null);
});

test('real-chain budget: the indexed render calls _sessionRowMatchesId O(R·A) times, not O(R²·A), with identical answers', () => {
  // Real index.html functions (not fakes). Before the change the 200 x 47 shape measured live at
  // 3,387,186 calls (~340 ms); the legacy per-row loop below reproduces ~1.56M in this harness.
  // The index removes the per-row factor; each activeSessionIdentityIds still scans the recent
  // list once (_recentSessionForTabId), so the bound is R x A, measured 9,248 here.
  const context = loadRealRecentActiveInfoContext();
  context.SessionSearchUtils = require('../public/js/session-search-utils.js');
  const R = 200;
  const A = 47;
  for (let i = 0; i < R; i += 1) {
    context.allRecentSessions.push({ sessionId: 'r' + i, agentSessionId: 'ag' + i, claudeSessionId: 'cl' + i });
  }
  for (let j = 0; j < A; j += 1) {
    const k = Math.floor((j * R) / A);
    context.state.sessions.set('r' + k, { sessionId: 'r' + k, agentSessionId: 'ag' + k });
  }
  const realMatch = context._sessionRowMatchesId;
  let calls = 0;
  context._sessionRowMatchesId = function countingMatch() { calls += 1; return realMatch.apply(this, arguments); };

  const legacy = context.allRecentSessions.map((row) => context.recentSessionActiveInfo(row));
  const legacyCalls = calls;
  calls = 0;
  const index = context.buildActiveIdentityIndex();
  const indexed = context.allRecentSessions.map((row) => context.recentSessionActiveInfo(row, index));
  const indexedCalls = calls;

  // Compare by value: legacy objects are created inside the vm realm, indexed ones by the module in
  // this realm, so a strict deepEqual would fail on prototype identity alone.
  assert.equal(JSON.stringify(indexed), JSON.stringify(legacy), 'indexed answers must equal the legacy loop exactly');
  assert.equal(indexed.filter(Boolean).length, A, 'every active session is found in the recent list');
  assert.ok(legacyCalls > 1000000, `legacy shape should reproduce the O(R^2*A) blow-up, got ${legacyCalls}`);
  assert.ok(indexedCalls <= R * A, `indexed render must stay within R*A=${R * A} matcher calls, got ${indexedCalls}`);
});
