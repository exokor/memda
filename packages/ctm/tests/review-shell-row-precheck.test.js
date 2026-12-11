'use strict';
// @test-inputs: ../public/index.html ../public/js/stream-view.js ../public/js/index/

// shell-session-history-resume: a click on
// a shell row in Recent Sessions goes through index.html `openSessionReview`, whose provider
// pre-check toasted "Transcript review is not available for this provider yet" and returned before
// `reviewSession` could route the row to the terminal-history pane. Observed live on the hub
// after CTM started persisting provider 'shell'. The shipped `openSessionReview` is run
// verbatim in a vm realm with stubbed collaborators.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');

/** Brace-matched extraction of one top-level function declaration (strings/comments masked). */
function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found`);
  let depth = 0;
  let i = source.indexOf('{', start);
  let quote = null;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') { i = source.indexOf('\n', i); continue; }
    if (ch === '/' && source[i + 1] === '*') { i = source.indexOf('*/', i) + 1; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`${name}: unbalanced braces`);
}

const CAPS = {
  claude: { structuredTranscript: true },
  shell: { structuredTranscript: false, historySurface: 'terminal' },
  cursor: { structuredTranscript: false },
};

function run(row) {
  const calls = { toast: [], review: [] };
  const sandbox = {
    state: { reviewingSessionId: null, tabOrder: [], sessions: new Map() },
    document: { querySelectorAll: () => [], querySelector: () => null },
    allRecentSessions: [],
    _lastServerSearchResults: [],
    // The caller passes the "show titles" flag in (no title helper reads the DOM).
    _siShowTitles: true,
    _recentSessionForTabId: (id) => (id === row.sessionId ? { ...row } : null),
    _sessionRowMatchesId: () => false,
    _sessionAgentSessionIds: () => [],
    findRecentSessionByAnyId: () => null,
    _clientNormalizeAgentType: (v) => (CAPS[v] ? v : null),
    _clientDetectAgentType: () => null,
    _clientAgentCaps: (t) => CAPS[t] || {},
    canonicalReviewSessionId: (s, id) => id,
    sessionDisplayText: (s) => s.title || '',
    toast: (msg) => calls.toast.push(msg),
    activateTab: () => {},
    reviewSession: (...args) => calls.review.push(args),
  };
  vm.createContext(sandbox);
  vm.runInContext(`${extractFunction(INDEX_HTML, 'openSessionReview')}\nopenSessionReview(${JSON.stringify(row.sessionId)});`, sandbox);
  return calls;
}

test('a shell row in Recent Sessions reaches reviewSession (terminal history), no toast', () => {
  const calls = run({ sessionId: '5e5521a6', agent: 'shell', title: 'shell - box a' });
  assert.deepEqual(calls.toast, []);
  assert.equal(calls.review.length, 1);
  assert.equal(calls.review[0][0], '5e5521a6');
  assert.equal(calls.review[0][3].agent, 'shell');
});

test('a provider with neither a transcript nor a terminal history surface still toasts', () => {
  const calls = run({ sessionId: 'c1', agent: 'cursor' });
  assert.deepEqual(calls.toast, ['Transcript review is not available for this provider yet']);
  assert.equal(calls.review.length, 0);
});

test('a structured-transcript row is unchanged', () => {
  const calls = run({ sessionId: 'a1', agent: 'claude' });
  assert.deepEqual(calls.toast, []);
  assert.equal(calls.review.length, 1);
});

test('the tab menu Transcript item lets a terminal-history surface through', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/stream-view.js'), 'utf8');
  assert.match(src, /caps\.structuredTranscript === false && caps\.historySurface !== 'terminal'/);
});
