'use strict';
// The phone's meta-warning removal.
//
// A BACKGROUND read failure paints NOTHING on the phone — there is no red bar, no Retry button and
// no raw `HTTP <n>` on any phone surface. The private API's own fallback is exactly `HTTP ${status}`
// (public/m/private-api.js), so the one transport fact is turned into plain words inside app.js's
// `responseErrorMessage`; a failure the owner CLICKED for (approve/deny/card) is answered in plain words
// too. The sidebar program chip reads `1 approval waiting` / `N approvals waiting` — never the bare
// `N to approve` fragment, and nothing at all when the count is 0 or unknown.
//
// `responseErrorMessage` is a closure inside public/m/app.js (no module.exports); the first test
// evaluates the SHIPPED slice of that file in a vm so the assertion runs the real source, not a copy.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const grantText = require('../public/js/core/grant-failure-text');
const tree = require('../public/js/core/active-session-tree');

const APP_PATH = path.join(__dirname, '..', 'public', 'm', 'app.js');
const APP_SRC = fs.readFileSync(APP_PATH, 'utf8');

/** The shipped `HTTP_STATUS_FALLBACK_RE` + `responseErrorMessage` slice of public/m/app.js, evaluated. */
function loadResponseErrorMessage() {
  const start = APP_SRC.indexOf('const HTTP_STATUS_FALLBACK_RE');
  assert.ok(start >= 0, 'public/m/app.js declares HTTP_STATUS_FALLBACK_RE');
  const tail = "return 'That request was refused.';\n  }";
  const tailAt = APP_SRC.indexOf(tail, start);
  assert.ok(tailAt >= 0, 'the plain-words fallback branch is present');
  const src = APP_SRC.slice(start, tailAt + tail.length);
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(src + '\n;__responseErrorMessage = responseErrorMessage;', sandbox);
  assert.equal(typeof sandbox.__responseErrorMessage, 'function');
  return sandbox.__responseErrorMessage;
}

test('responseErrorMessage turns the private API\'s raw `HTTP <n>` fallback into plain words', () => {
  const responseErrorMessage = loadResponseErrorMessage();
  // The exact shape public/m/private-api.js feeds it when a refusal body carried no message: `HTTP ${status}`.
  assert.equal(responseErrorMessage({}, 'HTTP 400'), 'That request was refused.');
  assert.equal(responseErrorMessage({}, 'HTTP 401'), 'This phone is not allowed to make that request.');
  assert.equal(responseErrorMessage({}, 'HTTP 403'), 'This phone is not allowed to make that request.');
  assert.equal(responseErrorMessage({}, 'HTTP 404'), 'That is no longer available.');
  assert.equal(responseErrorMessage({}, 'HTTP 500'), 'The server could not answer right now.');
  assert.equal(responseErrorMessage({}, 'HTTP 503'), 'The server could not answer right now.');
  // No candidate status may leave a raw HTTP token in the owner-visible string.
  for (let status = 400; status <= 599; status += 1) {
    assert.doesNotMatch(responseErrorMessage({}, 'HTTP ' + status), /HTTP\s*\d/,
      'status ' + status + ' must not reach the owner as a raw code');
  }
});

test('a server-authored message passes through unchanged (only the bare fallback is rewritten)', () => {
  const responseErrorMessage = loadResponseErrorMessage();
  assert.equal(responseErrorMessage({ message: 'Session no longer exists.' }, 'HTTP 500'), 'Session no longer exists.');
  assert.equal(responseErrorMessage({ error: 'insufficient_scope' }, 'HTTP 403'), 'insufficient_scope');
  assert.equal(responseErrorMessage({}, ''), '');
  // A message that merely CONTAINS a status is server-authored detail, not the bare fallback.
  assert.equal(responseErrorMessage({}, 'Failed with HTTP 500'), 'Failed with HTTP 500');
});

test('the transcript-load failure catch paints nothing for a plain background failure', () => {
  const at = APP_SRC.indexOf("console.debug('[transcript] session read failed'");
  assert.ok(at > 0, 'the silent path logs to the console as its only trace');
  // The error text it stores is refusal-gated: `refusal ? <machine copy> : ''` — a plain read failure
  // stores the empty string, so no red bar and no code is ever rendered.
  const region = APP_SRC.slice(Math.max(0, at - 900), at);
  assert.match(region, /state\.detail\.history\.error = refusal\s*\?[\s\S]*?\n\s*:\s*'';/,
    'a non-refusal (plain) failure stores NO error text — the neutral empty state shows instead');
  assert.match(region, /state\.detail\.history\.refusal = refusal;/);
  // The old shape put `err.message` (the raw `HTTP <n>`) straight on screen; it is gone.
  assert.doesNotMatch(region, /history\.error = err\.message/);
});

test('grantFailureText never emits a raw HTTP status for any refusal status', () => {
  const bodies = [
    { error: 'insufficient_scope' },
    { code: 'grant_not_pending' },
    { code: 'machine_unreachable', error: 'Machine box-alpha is unreachable', machineName: 'box-alpha' },
    {},
  ];
  for (const kind of ['pending', 'card', 'approve', 'deny']) {
    for (const status of [400, 401, 403, 404, 409, 500, 502, 503]) {
      for (const body of bodies) {
        const text = grantText.grantFailureText(kind, { status, body, sessionMachine: 'box-beta' });
        assert.ok(text, 'a line is always produced');
        assert.doesNotMatch(text, /HTTP\s*\d/, kind + '/' + status + ' must not paint a raw code: ' + text);
      }
    }
  }
  // The local refusal names the cause in words and drops the numeric status entirely.
  assert.equal(
    grantText.grantFailureText('pending', { status: 403, body: { error: 'insufficient_scope' } }),
    'Could not read pending grants — this phone is not allowed (insufficient_scope)');
  // A FORWARDED answer (the machine's own sentence) still names the machine, in words.
  assert.match(
    grantText.grantFailureText('pending', { status: 403, body: { code: 'insufficient_scope', machineName: 'box-alpha' } }),
    /^Could not read pending grants — box-alpha did not allow it: insufficient_scope/);
});

test('the program chip reads "1 approval waiting" / "N approvals waiting", never "N to approve"', () => {
  const root = (grants) => ({
    programId: 'p1', em: [{ id: 'em', title: 'EM' }],
    counts: { lanes: 1, grants }, lanes: [], workers: [],
  });
  const one = tree.programLanesChipHtml(root(1), false, {});
  assert.match(one, /<span class="program-lanes-waiting">1 approval waiting<\/span>/, one);
  assert.doesNotMatch(one, /to approve/, 'the bare fragment is gone');
  const two = tree.programLanesChipHtml(root(2), false, {});
  assert.match(two, /<span class="program-lanes-waiting">2 approvals waiting<\/span>/, two);
  // Zero (or an unknown count) paints nothing about approvals at all.
  for (const grants of [0, undefined, null]) {
    const html = tree.programLanesChipHtml(root(grants), false, {});
    assert.doesNotMatch(html, /approvals? waiting/);
    assert.doesNotMatch(html, /to approve/);
  }
});

test('a failed freshness check paints NOTHING — only "checking" is ever visible', () => {
  const freshness = require('../public/m/transcript-freshness');
  const el = { dataset: {}, textContent: 'stale text', hidden: false };
  const mod = freshness.createTranscriptFreshness({
    getDocument: () => ({ getElementById: (id) => (id === 'detail-freshness' ? el : null) }),
  });
  // 'checking' is the ONLY visible state (and the pre-existing pin at tests/rendering/scenarios/
  // mobile-pwa.spec.js:7472 + phone-reopen-fresh.spec.js:419 stay true).
  mod.setTranscriptFreshness('checking');
  assert.equal(el.textContent, 'Checking for new messages…');
  assert.equal(el.hidden, false);
  assert.equal(el.dataset.freshness, 'checking');
  // 'failed' paints nothing: no text, hidden — the console is the trace.
  const debugged = [];
  const realDebug = console.debug;
  console.debug = (...args) => { debugged.push(args); };
  try {
    mod.setTranscriptFreshness('failed');
  } finally {
    console.debug = realDebug;
  }
  assert.equal(el.textContent, '', 'the failure text is gone');
  assert.equal(el.hidden, true, 'and nothing is laid out for it');
  assert.equal(el.dataset.freshness, 'failed', 'the state is still recorded as data');
  assert.ok(debugged.some((args) => /transcript-freshness/.test(String(args[0]))), 'the console carries the trace');
  // 'verified' stays hidden, as it always was.
  mod.setTranscriptFreshness('verified');
  assert.equal(el.textContent, '');
  assert.equal(el.hidden, true);
  // The removed copy is nowhere in the module any more.
  assert.ok(!fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'transcript-freshness.js'), 'utf8')
    .includes("Couldn't check for new messages"));
});
