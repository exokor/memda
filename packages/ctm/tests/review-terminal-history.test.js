'use strict';
// @test-inputs: ../public/js/core/review-terminal-history.js ../public/js/terminal-text-plain.js ../public/js/core/recent-machine-source.js

// Client half — shell-session-history-resume
//
// (the parts a Node test can hold): a shell row's scrollback pages are rendered as
//        ANSI-stripped plain text, newest last, with the box's `?machine=` on every request.
// Zero archive rows render the settled-empty copy "No terminal output recorded for this shell."
// A stamped (box) row's scrollback request carries `machine=`; a hub/Local row's does not.
//
// The code under test is the SHIPPED client: public/js/core/review-terminal-history.js executed
// verbatim in a vm realm (the shell-resume-client.test.js technique — the file is a classic script,
// so its top-level function declarations land on the sandbox global), with the real
// recent-machine-source.js URL helper and the real terminal-text-plain.js stripper.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const REVIEW_TERMINAL_SOURCE = fs.readFileSync(
  path.join(ROOT, 'public/js/core/review-terminal-history.js'), 'utf8');
const TERMINAL_TEXT_PLAIN = require('../public/js/terminal-text-plain.js');
const machineSource = require('../public/js/core/recent-machine-source.js');

// ── a minimal DOM: textContent/appendChild/dataset/scrollTop are all this file touches ───────────
function makeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [],
    dataset: {},
    style: { cssText: '' },
    listeners: {},
    scrollTop: 0,
    scrollHeight: 0,
    _text: '',
    appendChild(child) { this.children.push(child); this._measure(); return child; },
    setAttribute(name, value) { this['attribute_' + name] = String(value); },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    _measure() { this.scrollHeight = this.textContent.length * 6; },
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); },
    set textContent(value) { this._text = String(value == null ? '' : value); this.children = []; this._measure(); },
  };
  return el;
}

function makeDocument() {
  const byId = new Map();
  return {
    byId,
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, makeElement('div'));
      return byId.get(id);
    },
    createElement: (tag) => makeElement(tag),
  };
}

/**
 * Run the shipped review-terminal-history.js in a vm realm with the page globals it reaches for.
 * `responses` is the queue of reliableJsonFetch answers, in call order (an Error value is thrown).
 */
function loadReviewTerminal({ responses = [], reviewMachine = '', bumpCounterOnFetch = false } = {}) {
  const document = makeDocument();
  const calls = {
    fetches: [], paneErrors: [], statuses: [], tabs: [], prefs: [], history: [], consoleErrors: [],
  };
  const state = { tabOrder: [], token: 'test-token', reviewMachine, reviewingSessionId: null };
  const context = {
    console: { error: (...args) => calls.consoleErrors.push(args.map(String).join(' ')), log() {} },
    state,
    document,
    history: { replaceState: (...args) => calls.history.push(args[2]) },
    location: { pathname: '/', search: '' },
    TerminalTextPlain: TERMINAL_TEXT_PLAIN,
    recentRequestUrl: machineSource.recentRequestUrl,
    recentSourceForFilter: machineSource.recentSourceForFilter,
    renderReviewInfo: () => '<div id="info"></div>',
    renderReviewActions: () => '<button>Resume</button>',
    _renderReviewStatus: (container, text, onRetry, detail) => calls.statuses.push({ container, text, onRetry, detail }),
    renderPaneError: (container, spec) => calls.paneErrors.push({ container, spec }),
    activateTab: (id) => calls.tabs.push(id),
    savePref: (key, value) => calls.prefs.push([key, value]),
    reliableJsonFetch: async (url) => {
      calls.fetches.push(url);
      if (bumpCounterOnFetch) state._reviewRequestCounter += 1; // a newer review takes over mid-flight
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
  vm.createContext(context);
  vm.runInContext(REVIEW_TERMINAL_SOURCE, context, { filename: 'review-terminal-history.js' });
  return { context, document, state, calls };
}

const run = (loaded, sessionData = null, opts = undefined) => loaded.context._reviewTerminalHistory(
  'sess-1', 'proj', 'Shell session', sessionData, opts);

const shellRow = (extra = {}) => Object.assign({ sessionId: 'sess-1', agent: 'shell', projectEntry: 'proj' }, extra);

// ── The one ANSI stripper ─────────────────────────────────────────────────────────────────
test('stripAnsi removes CSI, OSC and lone ESC pairs, and leaves plain text alone', () => {
  assert.equal(TERMINAL_TEXT_PLAIN.stripAnsi('\x1b[1;31mERROR\x1b[0m: boom'), 'ERROR: boom');
  assert.equal(TERMINAL_TEXT_PLAIN.stripAnsi('\x1b[?25lhidden\x1b[?25h'), 'hidden');
  assert.equal(TERMINAL_TEXT_PLAIN.stripAnsi('a\x1b]0;window title\x07b'), 'ab');
  assert.equal(TERMINAL_TEXT_PLAIN.stripAnsi('a\x1b]0;window title\x1b\\b'), 'ab');
  assert.equal(TERMINAL_TEXT_PLAIN.stripAnsi('x\x1b(BY'), 'xY');
  assert.equal(TERMINAL_TEXT_PLAIN.stripAnsi('plain $ echo hi'), 'plain $ echo hi');
  // \n and \r survive (callers split on them); other C0 controls and DEL do not.
  assert.equal(TERMINAL_TEXT_PLAIN.stripAnsi('one\ntwo\r\nthree\x07'), 'one\ntwo\r\nthree');
  // The sanitizer now shares this one implementation instead of carrying a private copy.
  const sanitizer = require('../public/js/codex-transient-restore-sanitize.js');
  assert.equal(typeof sanitizer.stripSlashCommandPopupRows, 'function');
});

// ── The URL builder ──────────────────────────────────────────────────────────────────────
test('a stamped row carries machine=/owner=self, a hub row carries neither', () => {
  const stamped = loadReviewTerminal({ reviewMachine: 'box-1' });
  stamped.state.reviewMachine = 'box-1';
  const boxUrl = stamped.context._reviewScrollbackUrl('sess-1', { fromRow: 12, count: 200, metadataOnly: true });
  assert.match(boxUrl, /^\/api\/session\/sess-1\/scrollback\?token=test-token/);
  assert.match(boxUrl, /&fromRow=12&count=200&metadataOnly=1&machine=box-1&owner=self$/);
  assert.match(boxUrl, /[?&]machine=box-1&owner=self/);
  // Only the parameters the caller actually named are spelled.
  assert.equal(stamped.context._reviewScrollbackUrl('sess-1', { count: 5 }).includes('&fromRow='), false);

  const local = loadReviewTerminal({ reviewMachine: '' });
  const hubUrl = local.context._reviewScrollbackUrl('sess-1', { metadataOnly: true });
  assert.equal(hubUrl, '/api/session/sess-1/scrollback?token=test-token&metadataOnly=1');
  assert.doesNotMatch(hubUrl, /machine=/);
});

test('the machine the REVIEW is on (state.reviewMachine) is what the URL spells', () => {
  const loaded = loadReviewTerminal({ reviewMachine: 'box-2' });
  assert.match(loaded.context._reviewScrollbackUrl('s', { count: 10 }), /machine=box-2&owner=self/);
  loaded.state.reviewMachine = '';
  assert.doesNotMatch(loaded.context._reviewScrollbackUrl('s', { count: 10 }), /machine=/);
});

// ── The paging math ────────────────────────────────────────────────────────────────────────
test('the newest page starts at max(firstRow, lastRow - maxRows + 1)', () => {
  const loaded = loadReviewTerminal();
  const page = loaded.context._reviewScrollbackPage({ maxRows: 100, archiveBounds: { firstRow: 0, lastRow: 250 } });
  assert.deepEqual(JSON.parse(JSON.stringify(page)), { fromRow: 151, count: 100, firstShown: 151, archiveFirstRow: 0 });
  // An archive shorter than a page starts at its own first row and offers nothing older.
  const short = loaded.context._reviewScrollbackPage({ maxRows: 100, archiveBounds: { firstRow: 0, lastRow: 49 } });
  assert.deepEqual(JSON.parse(JSON.stringify(short)), { fromRow: 0, count: 100, firstShown: 0, archiveFirstRow: 0 });
  // The flat shape a row page answers with is honoured too.
  const flat = loaded.context._reviewScrollbackPage({ maxRows: 4, firstRow: 10, lastRow: 20 });
  assert.equal(flat.fromRow, 17);
  // No archive at all: nothing shown, so the caller renders the empty status.
  const empty = loaded.context._reviewScrollbackPage({ maxRows: 100, archiveBounds: { firstRow: null, lastRow: null } });
  assert.equal(empty.firstShown, null);
});

// ── The happy path ───────────────────────────────────────────────────────────────────────
test('rows render ANSI-stripped, newest last, with a Load older bar over the block', async () => {
  const loaded = loadReviewTerminal({
    reviewMachine: 'box-1',
    responses: [
      { ok: true, rows: [], firstRow: null, lastRow: null, archiveBounds: { firstRow: 0, lastRow: 251 }, maxRows: 100 },
      {
        ok: true,
        rows: [
          { r: 151, a: '\x1b[32m$ ls\x1b[0m' },
          { r: 152, a: 'file-a.txt' },
          { r: 153, a: '\x1b]0;t\x07done' },
        ],
      },
    ],
  });
  await run(loaded, shellRow({ machine: 'box-1' }));

  const container = loaded.document.getElementById('review-messages');
  const pre = container.children.find(child => child.className === 'review-terminal-history');
  assert.ok(pre, 'one <pre class="review-terminal-history"> is rendered');
  assert.equal(pre.textContent, '$ ls\nfile-a.txt\ndone');
  assert.equal(container.dataset.reviewState, 'data');
  assert.equal(container.scrollTop, container.scrollHeight, 'the block opens scrolled to the newest line');
  // The metadata probe first, then the newest 100-row page (fromRow 152 = max(0, 251-100+1)).
  assert.equal(loaded.calls.fetches.length, 2);
  assert.match(loaded.calls.fetches[0], /metadataOnly=1&machine=box-1&owner=self$/);
  assert.match(loaded.calls.fetches[1], /fromRow=152&count=100/);
  assert.match(loaded.calls.fetches[1], /machine=box-1&owner=self/);
  assert.deepEqual(loaded.calls.paneErrors, []);
  assert.deepEqual(loaded.calls.tabs, ['review']);
  assert.equal(loaded.state.reviewingSessionId, 'sess-1');
  assert.equal(loaded.state.reviewMachine, 'box-1');
  assert.deepEqual(loaded.calls.prefs, [['reviewing_session', 'sess-1']]);
  assert.deepEqual(loaded.calls.history, ['/#review=sess-1']);

  // "Load older" fetches exactly the rows above the page and keeps the reader's place.
  const button = container.children[0].children[0];
  assert.equal(button.textContent, 'Load older');
  loaded.calls.fetches.length = 0;
  loaded.context.reliableJsonFetch = async (url) => {
    loaded.calls.fetches.push(url);
    return { ok: true, rows: [{ r: 52, a: 'older-1' }, { r: 53, a: 'older-2' }] };
  };
  const before = pre.textContent;
  await button.listeners.click[0]();
  assert.equal(loaded.calls.fetches[0], '/api/session/sess-1/scrollback?token=test-token&fromRow=52&count=100&machine=box-1&owner=self');
  assert.equal(pre.textContent, 'older-1\nolder-2\n' + before);
  assert.equal(container.children[0].children.length, 1, 'the bar still offers the rest of the archive');
});

// ── The empty state ──────────────────────────────────────────────────────────────────────
test('zero archive rows render "No terminal output recorded for this shell."', async () => {
  const loaded = loadReviewTerminal({
    responses: [{ ok: true, rows: [], firstRow: null, lastRow: null, archiveBounds: { firstRow: null, lastRow: null }, maxRows: 100 }],
  });
  await run(loaded, shellRow());
  assert.equal(loaded.calls.statuses.length, 1);
  assert.equal(loaded.calls.statuses[0].text, 'No terminal output recorded for this shell.');
  assert.equal(loaded.document.getElementById('review-messages').dataset.reviewState, 'settled-empty');
  assert.deepEqual(loaded.calls.paneErrors, []);
  assert.equal(loaded.calls.fetches.length, 1, 'an empty archive needs no row page');
});

test('a page that comes back empty also renders the empty status', async () => {
  const loaded = loadReviewTerminal({
    responses: [
      { ok: true, rows: [], archiveBounds: { firstRow: 0, lastRow: 0 }, maxRows: 100 },
      { ok: true, rows: [] },
    ],
  });
  await run(loaded, shellRow());
  assert.equal(loaded.calls.statuses[0].text, 'No terminal output recorded for this shell.');
  assert.equal(loaded.calls.fetches.length, 2);
});

// ── errors ──────────────────────────────────────────────────────────────────────────────────────
test('a failed metadata probe renders renderPaneError with the terminal-history title', async () => {
  const loaded = loadReviewTerminal({ responses: [new Error('HTTP 503')] });
  await run(loaded, shellRow({ machine: 'box-1' }));
  assert.equal(loaded.calls.paneErrors.length, 1);
  assert.equal(loaded.calls.paneErrors[0].spec.title, 'Could not load terminal history');
  assert.equal(loaded.calls.paneErrors[0].spec.detail, 'HTTP 503');
  assert.equal(loaded.document.getElementById('review-messages').dataset.reviewState, 'error');
  assert.equal(typeof loaded.calls.paneErrors[0].spec.onRetry, 'function');
});

test('a failed row page renders renderPaneError, and a superseded review paints nothing', async () => {
  const failed = loadReviewTerminal({
    responses: [
      { ok: true, rows: [], archiveBounds: { firstRow: 0, lastRow: 9 }, maxRows: 100 },
      { ok: false, error: 'scrollback_archive_unavailable' },
    ],
  });
  await run(failed, shellRow());
  assert.equal(failed.calls.paneErrors.length, 1);
  assert.equal(failed.calls.paneErrors[0].spec.detail, 'scrollback_archive_unavailable');

  // Supersede mid-flight: a newer review opens its own epoch while this one is awaiting the probe,
  // so this one must paint nothing at all (the same guard reviewSession uses).
  const superseded = loadReviewTerminal({
    responses: [
      { ok: true, rows: [], archiveBounds: { firstRow: 0, lastRow: 250 }, maxRows: 100 },
      { ok: true, rows: [{ r: 200, a: 'newest' }] },
    ],
    bumpCounterOnFetch: true,
  });
  await run(superseded, shellRow());
  assert.deepEqual(superseded.calls.statuses, []);
  assert.deepEqual(superseded.calls.paneErrors, []);
  assert.equal(superseded.document.getElementById('review-messages').dataset.reviewState, 'loading');
  assert.equal(superseded.calls.fetches.length, 1, 'a superseded review stops before the row page');
});

test('a non-shell row is not this file\'s business: reviewSession keeps the toast for it', () => {
  const sessionCommands = fs.readFileSync(path.join(ROOT, 'public/js/core/session-commands.js'), 'utf8');
  const dispatch = sessionCommands.match(
    /if \(explicitAgentType && _clientAgentCaps\(explicitAgentType\)\.historySurface === 'terminal'\) return _reviewTerminalHistory\([^\n]*\);/);
  assert.ok(dispatch, 'reviewSession dispatches a terminal-surface provider to _reviewTerminalHistory');
  assert.match(sessionCommands, /toast\('Transcript review is not available for this provider yet'\)/);
});
